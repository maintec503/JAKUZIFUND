// The trading bot: watches new pump.fun launches, checks them, buys, tracks and sells.
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { Chain } = require('./chain');
const Trending = require('./trending');

const FEED_URL = 'wss://pumpportal.fun/api/data';
const DATA_FILE = path.join(__dirname, '..', 'data', 'state.json');
const SUPPLY = 1e9; // every pump.fun coin has 1 billion tokens
const BASE_FEE_SOL = 0.000005; // Solana's own fee for one transaction

const DEFAULT_SETTINGS = {
  testMode: true,
  buyUsd: 10,
  takeProfitX: 20,
  stopLossPct: 50,
  maxHoldMinutes: 60,
  maxOpen: 5,
  maxBuysPerHour: 20,
  dailyLossLimitUsd: 50,
  slippagePct: 25,
  priorityFeeSol: 0.0005,
  checks: {
    on: false, // off = buy every new coin
    maxDevBuyPct: 10,
    requireSocials: true,
    maxCreatorLaunches: 1,
    skipMayhem: true,
    blockedWords: ''
  },
  trending: { // rules for the "Buy trending coins" button
    perClick: 3,
    minLiquidityUsd: 20000,
    minAgeMinutes: 30,
    minTraders1h: 150,
    maxRise1hPct: 300,
    maxTop10Pct: 30,
    maxInsiderPct: 20,
    requireSocials: true
  }
};
const TRENDING_LIMITS = {
  perClick: [1, 20], minLiquidityUsd: [0, 1e9], minAgeMinutes: [0, 1e6], minTraders1h: [0, 1e6],
  maxRise1hPct: [0, 1e6], maxTop10Pct: [1, 100], maxInsiderPct: [0, 100]
};

const LIMITS = {
  buyUsd: [1, 100000], takeProfitX: [1.1, 1000], stopLossPct: [0, 99], maxHoldMinutes: [0, 100000],
  maxOpen: [1, 50], maxBuysPerHour: [1, 1000], dailyLossLimitUsd: [0, 1e7], slippagePct: [1, 99], priorityFeeSol: [0, 0.1]
};
const clamp = (v, [lo, hi], d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);

class Bot {
  constructor({ rpcUrl, keypair, proxyAgent }) {
    this.chain = new Chain(rpcUrl);
    this.keypair = keypair || null;
    this.wallet = keypair ? keypair.publicKey.toBase58() : null;
    this.proxyAgent = proxyAgent;
    this.settings = structuredClone(DEFAULT_SETTINGS);
    this.running = false;
    this.positions = [];
    this.history = [];
    this.log = [];
    this.launches = [];
    this.stats = { seen: 0, passed: 0, bought: 0 };
    this.creators = new Map(); // creator -> launch times (last 24h)
    this.buyTimes = []; // times of buys in the last hour
    this.solUsd = null;
    this.walletSol = null;
    this.feedStatus = 'connecting';
    this.trending = { status: 'idle', items: [] }; // the last "Buy trending coins" research
    this.load();
    if (!this.keypair) this.settings.testMode = true;
  }

  // ---------- persistence ----------
  load() {
    try {
      const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      this.settings = { ...this.settings, ...s.settings, checks: { ...this.settings.checks, ...(s.settings || {}).checks },
        trending: { ...this.settings.trending, ...(s.settings || {}).trending } };
      this.positions = (s.positions || []).filter(p => p.status !== 'buying').map(p => ({ ...p, status: 'open' }));
      this.history = s.history || [];
    } catch (e) { /* first run */ }
  }
  // Saved right away (write to a temp file, then swap) so a crash or shutdown never loses a trade.
  save() {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const positions = this.positions.filter(p => p.status !== 'buying').map(({ reserves, ...p }) => p);
      fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify({ settings: this.settings, positions, history: this.history.slice(0, 500) }, null, 2));
      fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
    } catch (e) { console.error('Could not save state: ' + e.message); }
  }
  note(msg, level = 'info') {
    this.log.unshift({ t: Date.now(), level, msg });
    this.log.length = Math.min(this.log.length, 200);
    console.log(`[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`);
  }

  // ---------- settings / controls ----------
  updateSettings(input) {
    const next = structuredClone(this.settings);
    for (const k of Object.keys(LIMITS)) if (k in input) next[k] = clamp(input[k], LIMITS[k], next[k]);
    if ('testMode' in input) {
      const wantTest = !!input.testMode;
      if (!wantTest && !this.keypair) throw new Error('Add your wallet key to the .env file before turning on live trading.');
      if (wantTest !== this.settings.testMode && this.positions.length) throw new Error('Close all open coins before switching between test and live mode.');
      next.testMode = wantTest;
    }
    const c = input.checks || {};
    if ('maxDevBuyPct' in c) next.checks.maxDevBuyPct = clamp(c.maxDevBuyPct, [0, 100], next.checks.maxDevBuyPct);
    if ('maxCreatorLaunches' in c) next.checks.maxCreatorLaunches = clamp(c.maxCreatorLaunches, [1, 1000], next.checks.maxCreatorLaunches);
    if ('on' in c) next.checks.on = !!c.on;
    if ('requireSocials' in c) next.checks.requireSocials = !!c.requireSocials;
    if ('skipMayhem' in c) next.checks.skipMayhem = !!c.skipMayhem;
    if ('blockedWords' in c) next.checks.blockedWords = String(c.blockedWords).slice(0, 1000);
    const tr = input.trending || {};
    for (const k of Object.keys(TRENDING_LIMITS)) if (k in tr) next.trending[k] = clamp(tr[k], TRENDING_LIMITS[k], next.trending[k]);
    if ('requireSocials' in tr) next.trending.requireSocials = !!tr.requireSocials;
    this.settings = next;
    this.save();
    this.note('Settings saved' + (next.testMode ? ' (test mode)' : ' (LIVE mode)'));
  }

  // Connect, replace or remove the trading wallet while running.
  setWallet(kp) {
    if (this.positions.some(p => !p.test)) throw new Error('Sell your live coins before changing the wallet.');
    this.keypair = kp || null;
    this.wallet = kp ? kp.publicKey.toBase58() : null;
    this.walletSol = null;
    if (!kp && !this.settings.testMode) { this.settings.testMode = true; this.running = false; this.save(); }
    this.refreshWallet();
    this.note(kp ? `Wallet connected: ${this.wallet}` : 'Wallet removed: test mode only');
  }

  start() {
    if (this.solUsd == null) throw new Error('Waiting for the SOL price. Try again in a few seconds.');
    if (this.lossToday() >= this.settings.dailyLossLimitUsd && this.settings.dailyLossLimitUsd > 0) throw new Error("Today's loss limit is reached. Raise it in settings to keep buying.");
    this.running = true;
    this.note(`Bot started in ${this.settings.testMode ? 'TEST' : 'LIVE'} mode: buying new coins`);
  }
  stop() {
    this.running = false;
    this.note('Bot stopped buying. Open coins are still tracked and will sell at your targets.');
  }
  async kill() {
    this.running = false;
    if (this.trending.status === 'scanning') this.trending.aborted = true;
    this.positions.forEach(p => { if (p.status === 'stuck') p.status = 'open'; });
    const open = this.positions.filter(p => p.status === 'open');
    this.note(`KILL SWITCH: stopped buying and selling all ${open.length} open coin(s) now`, 'warn');
    await Promise.all(open.map(p => this.sell(p, 'kill switch')));
  }
  async closeOne(mint) {
    const p = this.positions.find(x => x.mint === mint && (x.status === 'open' || x.status === 'stuck'));
    if (!p) throw new Error('That coin is not open.');
    p.status = 'open';
    await this.sell(p, 'closed by you');
  }

  // ---------- main loops ----------
  run() {
    this.connectFeed();
    const priceLoop = async () => {
      await this.refreshSolPrice();
      setTimeout(priceLoop, this.solUsd == null ? 10000 : 60000);
    };
    priceLoop();
    setInterval(() => this.refreshWallet(), 15000);
    this.refreshWallet();
    const tick = async () => {
      try { await this.trackPrices(); } catch (e) { this.note('Price update failed: ' + e.message, 'error'); }
      setTimeout(tick, 1500);
    };
    tick();
  }

  connectFeed() {
    const ws = new WebSocket(FEED_URL, this.proxyAgent ? { agent: this.proxyAgent } : {});
    ws.on('open', () => {
      this.feedStatus = 'live';
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      this.note('Connected to the pump.fun new-coin feed');
    });
    ws.on('message', d => {
      let m; try { m = JSON.parse(d); } catch (e) { return; }
      if (m.txType === 'create' && m.pool === 'pump' && m.mint) this.onLaunch(m).catch(e => this.note('Launch handling failed: ' + e.message, 'error'));
    });
    const retry = () => {
      if (this.feedStatus === 'reconnecting') return;
      this.feedStatus = 'reconnecting';
      this.note('New-coin feed disconnected, reconnecting…', 'warn');
      setTimeout(() => this.connectFeed(), 3000);
    };
    ws.on('close', retry);
    ws.on('error', () => ws.terminate());
  }

  async refreshSolPrice() {
    try {
      const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { signal: AbortSignal.timeout(8000) });
      const p = (await r.json()).solana.usd;
      if (p > 0) this.solUsd = p;
    } catch (e) { if (this.solUsd == null) this.note('Could not get the SOL price yet, retrying: ' + e.message, 'warn'); }
  }
  async refreshWallet() {
    if (!this.wallet) return;
    try { this.walletSol = await this.chain.solBalance(this.wallet); } catch (e) { /* try again later */ }
  }

  lossToday() {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const pnl = this.history.filter(h => h.soldAt >= start.getTime() && h.test === this.settings.testMode).reduce((s, h) => s + h.pnlUsd, 0);
    return Math.max(0, -pnl);
  }

  // ---------- launch checks ----------
  async onLaunch(m) {
    // Fill in anything a launch message left out.
    m.symbol = String(m.symbol || m.name || m.mint.slice(0, 6)).slice(0, 24);
    m.name = String(m.name || m.symbol).slice(0, 60);
    if (!m.bondingCurveKey) {
      try { m.bondingCurveKey = Chain.curveFor(m.mint); } catch (e) { return; }
    }
    this.stats.seen++;
    const now = Date.now();
    const times = (this.creators.get(m.traderPublicKey) || []).filter(t => now - t < 86400000);
    times.push(now);
    this.creators.set(m.traderPublicKey, times);
    if (this.creators.size > 20000) this.creators.clear();

    if (!this.running) return;
    const s = this.settings, c = s.checks;
    const entry = { t: now, mint: m.mint, name: m.name, symbol: m.symbol, ok: false, bought: false, reason: '', checks: [] };
    const check = (label, ok, detail) => entry.checks.push({ label, ok, detail });

    // Always: read the coin's real price curve on Solana (the launch message can be wrong)
    // and skip coins that are not priced in SOL the normal way, since the robot cannot value them.
    m.curve = await this.chain.curve(m.bondingCurveKey);
    check('Priced in SOL', Chain.pricedInSol(m.curve), !m.curve ? 'could not read its price on Solana yet'
      : Chain.pricedInSol(m.curve) ? 'normal pump.fun SOL curve' : 'not priced in SOL the normal way: the robot cannot value it');
    if (c.on) await this.runChecks(m, entry, times, check);
    const failed = entry.checks.find(x => x.ok === false);
    if (failed) { entry.reason = failed.detail; return this.addLaunch(entry); }

    // The coin passed (or checks are off). Now the bot's own limits.
    this.stats.passed++;
    entry.ok = true;
    this.buyTimes = this.buyTimes.filter(t => now - t < 3600000);
    if (this.openCount() >= s.maxOpen) { entry.reason = `not bought: already holding ${s.maxOpen} coins`; return this.addLaunch(entry); }
    if (this.buyTimes.length >= s.maxBuysPerHour) { entry.reason = `not bought: ${s.maxBuysPerHour} buys this hour (limit)`; return this.addLaunch(entry); }
    if (s.dailyLossLimitUsd > 0 && this.lossToday() >= s.dailyLossLimitUsd) {
      this.running = false;
      this.note("Today's loss limit reached: bot stopped buying", 'warn');
      entry.reason = "not bought: today's loss limit is reached";
      return this.addLaunch(entry);
    }
    this.buyTimes.push(now);
    entry.reason = c.on ? 'passed all checks: buying' : 'new coin: buying';
    this.addLaunch(entry);
    entry.bought = await this.buy(m);
    entry.reason = entry.bought ? 'BOUGHT' : 'buy failed';
  }

  async runChecks(m, entry, times, check) {
    const c = this.settings.checks;
    // Every quick check runs, so the robot can show each light.
    const devPct = (Number(m.initialBuy) || 0) / SUPPLY * 100;
    check('Creator bag', devPct <= c.maxDevBuyPct, `creator bought ${devPct.toFixed(1)}% (limit ${c.maxDevBuyPct}%)`);
    check('Not a serial launcher', times.length <= c.maxCreatorLaunches, `creator launched ${times.length} coin${times.length > 1 ? 's' : ''} in 24h (limit ${c.maxCreatorLaunches})`);
    if (c.skipMayhem) check('Not Mayhem Mode', !m.is_mayhem_mode, m.is_mayhem_mode ? 'Mayhem Mode coin' : 'normal coin');
    const words = c.blockedWords.split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
    const bad = words.find(w => `${m.name} ${m.symbol}`.toLowerCase().includes(w));
    if (words.length) check('No blocked words', !bad, bad ? `contains "${bad}"` : 'name is clean');
    check('Mint & freeze off', true, 'always switched off on pump.fun');

    const firstFail = entry.checks.find(x => !x.ok);
    if (c.requireSocials) {
      if (firstFail) check('Has website / X / Telegram', null, 'not checked');
      else {
        const socials = await this.socials(m.uri);
        check('Has website / X / Telegram', !!socials, socials ? socials.join(', ') : 'no links found');
      }
    }
  }

  async socials(uri) {
    if (!uri) return null;
    try {
      const r = await fetch(uri, { signal: AbortSignal.timeout(1500) });
      const j = await r.json();
      const links = ['website', 'twitter', 'telegram'].filter(k => typeof j[k] === 'string' && /^https?:\/\//i.test(j[k].trim()));
      return links.length ? links : null;
    } catch (e) { return null; }
  }

  addLaunch(entry) {
    this.launches.unshift(entry);
    this.launches.length = Math.min(this.launches.length, 60);
  }
  openCount() { return this.positions.filter(p => p.status !== 'closed').length; }

  // ---------- trading ----------
  async buy(m) {
    const s = this.settings;
    const buySol = +(s.buyUsd / this.solUsd).toFixed(6);
    const pos = {
      mint: m.mint, name: m.name, symbol: m.symbol, curveKey: m.bondingCurveKey, phase: m.phase || 'curve', source: m.source || 'launch',
      status: 'buying', test: s.testMode, boughtAt: Date.now(), costSol: 0, costUsd: 0, tokens: 0,
      entryPrice: 0, price: 0, x: 1, peakX: 1, sellTries: 0
    };
    this.positions.push(pos);
    try {
      if (s.testMode) {
        // Price the pretend buy from the coin's real curve on Solana, read just before.
        let r = pos.phase === 'curve' && m.curve && !m.curve.complete ? { ...m.curve, phase: 'curve' } : null;
        if (!r) [r] = [...(await this.chain.reserves([pos])).values()];
        if (!r) throw new Error('could not read the coin price');
        pos.tokens = Math.min(Chain.simBuy(r, buySol), r.realTok ?? Infinity);
        pos.costSol = buySol + this.txFeeSol(); // count the network fee a real buy pays
      } else {
        // Keep a little SOL back for fees and the token account each new coin needs.
        if (this.walletSol != null && this.walletSol < buySol + 0.02) throw new Error(`wallet has ${this.walletSol.toFixed(4)} SOL, not enough to buy`);
        const before = await this.chain.solBalance(this.wallet);
        pos.buySig = await this.chain.trade(this.keypair, {
          action: 'buy', mint: m.mint, amount: buySol, denominatedInSol: 'true',
          // Only on pump.fun: its bonding curve, or its own PumpSwap pool once a coin has graduated.
          slippage: s.slippagePct, priorityFee: s.priorityFeeSol, pool: pos.phase === 'pumpswap' ? 'pump-amm' : 'pump'
        });
        let tokens = 0;
        for (let i = 0; i < 6 && !tokens; i++) {
          tokens = await this.chain.tokenBalance(this.wallet, m.mint).catch(() => 0);
          if (!tokens) await new Promise(r => setTimeout(r, 800));
        }
        if (!tokens) throw new Error('buy went through but no tokens arrived');
        const after = await this.chain.solBalance(this.wallet);
        pos.tokens = tokens;
        pos.costSol = Math.max(buySol, before - after);
      }
      pos.costUsd = pos.costSol * this.solUsd;
      pos.entryPrice = pos.costSol / pos.tokens;
      pos.price = pos.entryPrice;
      pos.cashX = 1;
      pos.status = 'open';
      this.stats.bought++;
      this.note(`${pos.test ? '[TEST] ' : ''}Bought ${m.symbol} (${m.name})${pos.source === 'trending' ? ' [trending]' : ''} for ${pos.costSol.toFixed(4)} SOL ($${pos.costUsd.toFixed(2)})`, 'trade');
      this.save();
      return true;
    } catch (e) {
      // A live buy can land even when confirming it timed out: keep the coin if tokens arrived.
      const tokens = pos.test ? 0 : await this.chain.tokenBalance(this.wallet, m.mint).catch(() => 0);
      if (tokens > 0) {
        pos.tokens = tokens;
        pos.costSol = buySol;
        pos.costUsd = buySol * this.solUsd;
        pos.entryPrice = buySol / tokens;
        pos.price = pos.entryPrice;
        pos.status = 'open';
        this.stats.bought++;
        this.note(`Bought ${m.symbol} (confirmation was slow: ${e.message})`, 'trade');
        this.save();
        return true;
      }
      this.positions = this.positions.filter(p => p !== pos);
      this.note(`Buy of ${m.symbol} failed: ${e.message}`, 'error');
      return false;
    }
  }

  // ---------- "Buy trending coins" button ----------
  startTrending() {
    if (this.trending.status === 'scanning') throw new Error('Already researching trending coins. Wait for it to finish.');
    if (this.solUsd == null) throw new Error('Waiting for the SOL price. Try again in a few seconds.');
    const t = this.trending = { status: 'scanning', startedAt: Date.now(), message: 'Finding trending pump.fun coins…', items: [], bought: 0 };
    this.note(`Researching trending pump.fun coins (${this.settings.testMode ? 'test' : 'LIVE'} mode)…`);
    this.scanTrending(t)
      .catch(e => { t.status = 'error'; t.message = 'Research stopped: ' + e.message; this.note(t.message, 'error'); })
      .finally(() => { t.finishedAt = Date.now(); });
  }

  async scanTrending(t) {
    const s = this.settings, rules = s.trending;
    const list = await Trending.findTrending();
    t.items = list.map(c => ({ mint: c.mint, symbol: c.symbol, name: c.name, phase: c.phase, mcapUsd: c.mcapUsd, change1h: c.change1h, checks: [], result: 'waiting', reason: '' }));
    if (!list.length) { t.status = 'done'; t.message = 'No pump.fun coins are trending right now. Try again later.'; return this.note(t.message); }
    for (const [i, c] of list.entries()) {
      const item = t.items[i];
      t.message = `Checking $${c.symbol} (${i + 1} of ${list.length})…`;
      if (t.aborted) { item.result = 'not checked'; item.reason = 'kill switch pressed'; continue; }
      if (t.bought >= rules.perClick) { item.result = 'not checked'; item.reason = `already bought ${rules.perClick} (your limit per click)`; continue; }
      if (this.openCount() >= s.maxOpen) { item.result = 'not checked'; item.reason = `already holding ${s.maxOpen} coins (Max coins at once)`; continue; }
      item.result = 'checking';
      const passed = await this.checkTrending(c, item, list).catch(e => { item.checks.push({ label: 'Research', ok: false, detail: e.message }); return false; });
      if (!passed) { item.result = 'skipped'; item.reason = (item.checks.find(x => x.ok === false) || {}).detail || 'failed a check'; continue; }
      if (t.aborted) { item.result = 'not bought'; item.reason = 'kill switch pressed'; continue; }
      if (this.positions.some(p => p.mint === c.mint)) { item.result = 'not bought'; item.reason = 'the robot already holds it'; continue; }
      if (this.openCount() >= s.maxOpen) { item.result = 'not bought'; item.reason = `already holding ${s.maxOpen} coins (Max coins at once)`; continue; }
      if (s.dailyLossLimitUsd > 0 && this.lossToday() >= s.dailyLossLimitUsd) { item.result = 'not bought'; item.reason = "today's loss limit is reached"; continue; }
      item.result = 'buying';
      const ok = await this.buy({ mint: c.mint, name: c.name, symbol: c.symbol, bondingCurveKey: Chain.curveFor(c.mint), phase: c.phase, curve: c.curve, source: 'trending' });
      item.result = ok ? 'bought' : 'not bought';
      item.reason = ok ? '' : 'buy failed (see activity log)';
      if (ok) t.bought++;
    }
    const skipped = t.items.filter(x => x.result === 'skipped').length;
    t.status = 'done';
    t.message = t.aborted ? `Stopped by the kill switch after buying ${t.bought}.`
      : `Done: bought ${t.bought} of ${list.length} trending pump.fun coins. ${skipped} did not pass the checks.`;
    this.note(t.message, t.bought ? 'trade' : 'info');
  }

  // Runs every check on one trending coin, cheapest first; stops at the first failure.
  async checkTrending(c, item, list) {
    const rules = this.settings.trending;
    const check = (label, ok, detail) => item.checks.push({ label, ok, detail });
    const failed = () => item.checks.some(x => x.ok === false);
    const later = labels => labels.forEach(l => check(l, null, 'not checked'));
    const money = v => '$' + Math.round(v).toLocaleString('en-US');

    const ownPool = c.phase === 'pumpswap' ? Chain.poolAddress(c.mint) : Chain.curveFor(c.mint);
    check('Real pump.fun coin', ownPool === c.pool, ownPool === c.pool
      ? (c.phase === 'pumpswap' ? "trades on pump.fun's own PumpSwap pool" : 'still on its pump.fun curve') : "this pool is not pump.fun's own");

    let solInPool = null;
    if (c.phase === 'curve') {
      c.curve = await this.chain.curve(Chain.curveFor(c.mint), 2);
      const ok = Chain.pricedInSol(c.curve) && !c.curve.complete;
      check('Priced in SOL', ok, !c.curve ? 'could not read its price on Solana' : c.curve.complete ? 'just graduated to PumpSwap: try again in a minute'
        : ok ? 'normal pump.fun SOL curve' : 'not priced in SOL the normal way');
      if (ok) solInPool = c.curve.realSol;
    } else {
      const r = (await this.chain.reserves([{ mint: c.mint, phase: 'pumpswap' }]).catch(() => new Map())).get(c.mint);
      check('Priced in SOL', !!r, r ? 'SOL pool on PumpSwap' : 'could not read its pool on Solana');
      if (r) solInPool = r.sol;
    }
    if (solInPool != null) {
      const liq = solInPool * 2 * this.solUsd; // both sides of the pool
      check('Enough money in the pool', liq >= rules.minLiquidityUsd, `${money(liq)} in the pool (min ${money(rules.minLiquidityUsd)})`);
    }
    const ageMin = c.createdAt ? (Date.now() - c.createdAt) / 60000 : 0;
    const age = ageMin < 60 ? `${Math.floor(ageMin)} min` : ageMin < 2880 ? `${Math.floor(ageMin / 60)} h` : `${Math.floor(ageMin / 1440)} days`;
    check('Not brand new', ageMin >= rules.minAgeMinutes, `on this pool for ${age} (min ${rules.minAgeMinutes} min)`);
    check('Many traders', c.traders1h >= rules.minTraders1h, `${c.traders1h} traders in the last hour (min ${rules.minTraders1h})`);
    // Real coins trade both ways. Far more sellers = being dumped; almost no sellers = often bots pumping it.
    const ratio = c.buyers1h / Math.max(1, c.sellers1h), flow = `${c.buyers1h} buyers vs ${c.sellers1h} sellers in the last hour`;
    check('Healthy buying', ratio >= 0.9 && ratio <= 8, ratio < 0.9 ? `${flow}: more selling than buying` : ratio > 8 ? `${flow}: one-sided, looks like bots pumping it` : flow);
    const pct = Math.round(c.change1h) || 0, move = `${pct > 0 ? '+' : ''}${pct}% in the last hour`;
    check('Not pumped or crashing', c.change1h <= rules.maxRise1hPct && c.change1h >= -30,
      c.change1h > rules.maxRise1hPct ? `${move}: already pumped (max +${rules.maxRise1hPct}%)` : c.change1h < -30 ? `${move}: falling hard` : move);
    const same = x => x.toLowerCase().replace(/[^a-z0-9]/g, '');
    const bigger = list.find(o => o !== c && (same(o.symbol) === same(c.symbol) || (o.name && same(o.name) === same(c.name))) && (o.mcapUsd || 0) > (c.mcapUsd || 0));
    check('Not a copycat', !bigger, bigger ? `a bigger coin also called $${bigger.symbol} is trending` : 'no bigger trending coin with this name');

    const slow = [...(rules.requireSocials ? ['Has website / X / Telegram'] : []), 'Holders spread out', 'Insiders hold little', 'Not flagged by RugCheck'];
    if (failed()) { later(slow); return false; }

    if (rules.requireSocials) {
      const links = await Trending.socialLinks(c.mint).catch(() => null);
      check('Has website / X / Telegram', !!(links && links.length), links ? (links.join(', ') || 'no links found') : 'could not reach DexScreener');
      if (failed()) { later(slow.slice(1)); return false; }
    }
    const rep = await Trending.safetyReport(c.mint).catch(() => null);
    if (!rep) { ['Holders spread out', 'Insiders hold little', 'Not flagged by RugCheck'].forEach(l => check(l, false, 'could not get the RugCheck report')); return false; }
    check('Holders spread out', rep.top10Pct <= rules.maxTop10Pct, `top 10 wallets hold ${rep.top10Pct.toFixed(1)}% (max ${rules.maxTop10Pct}%)${rep.holders ? `, ${rep.holders.toLocaleString('en-US')} holders` : ''}`);
    check('Insiders hold little', rep.insiderPct <= rules.maxInsiderPct, `linked insider wallets hold ${rep.insiderPct.toFixed(1)}% (max ${rules.maxInsiderPct}%)`);
    const flag = rep.rugged ? 'RugCheck marks it as rugged' : rep.danger.length ? 'danger: ' + rep.danger.join(', ') : rep.authorityOn ? 'mint or freeze authority is still on' : 'no danger flags';
    check('Not flagged by RugCheck', !rep.rugged && !rep.danger.length && !rep.authorityOn, flag);
    return !failed();
  }

  async trackPrices() {
    const open = this.positions.filter(p => p.status === 'open');
    if (!open.length) return;
    const res = await this.chain.reserves(open);
    const s = this.settings;
    for (const p of open) {
      const r = res.get(p.mint);
      if (!r) continue;
      p.reserves = r;
      p.phase = r.phase;
      p.price = r.price;
      p.x = r.price / p.entryPrice;
      p.peakX = Math.max(p.peakX, p.x);
      // What selling right now would really put back in the wallet, after pump.fun's fee,
      // the price drop from our own sale and the network fee. The selling rules use this, so
      // "take profit at 2x" means $1 really comes back as $2.
      p.cashSol = this.cashOut(p, r);
      p.cashX = p.cashSol / p.costSol;
      let reason = null;
      if (p.cashX >= s.takeProfitX) reason = `take profit: money is ${p.cashX.toFixed(2)}x`;
      else if (s.stopLossPct > 0 && p.cashX <= 1 - s.stopLossPct / 100) reason = `stop loss: money is ${p.cashX.toFixed(2)}x`;
      else if (s.maxHoldMinutes > 0 && Date.now() - p.boughtAt >= s.maxHoldMinutes * 60000) reason = `time limit (${s.maxHoldMinutes} min)`;
      if (reason) this.sell(p, reason);
    }
  }

  // Network fee for one trade: Solana's base fee plus the priority fee from settings.
  txFeeSol() { return BASE_FEE_SOL + this.settings.priorityFeeSol; }

  // SOL a sale of the whole bag would bring back now, after every fee. A live buy also paid
  // about 0.002 SOL to open the coin's token account, which the robot gets back when it sells.
  cashOut(p, r) {
    return Math.max(0, Chain.simSell(r, p.tokens) - this.txFeeSol() + (p.test ? 0 : Chain.TOKEN_ACCOUNT_RENT));
  }

  async sell(p, reason) {
    if (p.status !== 'open') return;
    p.status = 'selling';
    try {
      let proceedsSol;
      if (p.test) {
        let r = p.reserves;
        if (!r) r = (await this.chain.reserves([p])).get(p.mint);
        if (!r) throw new Error('could not read the coin price');
        proceedsSol = Math.max(0, Chain.simSell(r, p.tokens) - this.txFeeSol());
      } else {
        const before = await this.chain.solBalance(this.wallet);
        p.sellSig = await this.chain.trade(this.keypair, {
          action: 'sell', mint: p.mint, amount: '100%', denominatedInSol: 'false',
          slippage: Math.min(99, this.settings.slippagePct + p.sellTries * 10), priorityFee: this.settings.priorityFeeSol, pool: 'auto'
        });
        // Close the now-empty token account so its ~0.002 SOL deposit comes back to the wallet.
        // On a $1 trade that deposit is a big part of the money, so it matters.
        const rent = await this.chain.closeEmptyTokenAccounts(this.keypair, p.mint).catch(e => {
          this.note(`Could not close the empty ${p.symbol} token account (its small deposit stays in it): ${e.message}`, 'warn');
          return 0;
        });
        if (rent > 0) p.rentBackSol = rent;
        const after = await this.chain.solBalance(this.wallet);
        proceedsSol = Math.max(0, after - before);
      }
      const pnlSol = proceedsSol - p.costSol;
      const h = {
        mint: p.mint, name: p.name, symbol: p.symbol, test: p.test, boughtAt: p.boughtAt, soldAt: Date.now(),
        costSol: p.costSol, proceedsSol, pnlSol, pnlUsd: pnlSol * (this.solUsd || 0), x: p.x, peakX: p.peakX,
        cashX: p.costSol > 0 ? proceedsSol / p.costSol : 0, rentBackSol: p.rentBackSol,
        reason, buySig: p.buySig, sellSig: p.sellSig, source: p.source
      };
      this.history.unshift(h);
      this.positions = this.positions.filter(x => x !== p);
      this.note(`${p.test ? '[TEST] ' : ''}Sold ${p.symbol}: ${reason}. ${pnlSol >= 0 ? 'Profit' : 'Loss'} ${pnlSol.toFixed(4)} SOL ($${h.pnlUsd.toFixed(2)})`, 'trade');
      this.save();
      this.refreshWallet();
    } catch (e) {
      p.sellTries++;
      p.status = p.sellTries >= 5 ? 'stuck' : 'open';
      this.note(`Sell of ${p.symbol} failed (try ${p.sellTries}): ${e.message}${p.status === 'stuck' ? '. Stopped retrying: sell it yourself on pump.fun.' : ''}`, 'error');
      this.save();
    }
  }

  // ---------- dashboard data ----------
  snapshot() {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const mode = this.settings.testMode;
    const mine = this.history.filter(h => h.test === mode);
    const sum = arr => arr.reduce((s, h) => s + h.pnlUsd, 0);
    return {
      running: this.running, feedStatus: this.feedStatus, wallet: this.wallet, walletSol: this.walletSol, solUsd: this.solUsd, walletSource: this.walletSource || null,
      settings: this.settings, stats: this.stats,
      trending: { ...this.trending, aborted: undefined },
      pnl: { todayUsd: sum(mine.filter(h => h.soldAt >= start.getTime())), totalUsd: sum(mine), trades: mine.length, wins: mine.filter(h => h.pnlSol > 0).length },
      // "Value now" = what selling now would really bring back, after fees.
      positions: this.positions.map(({ reserves, ...p }) => ({ ...p,
        valueUsd: (reserves ? this.cashOut(p, reserves) : p.cashSol ?? p.costSol) * (this.solUsd || 0) })),
      history: this.history.slice(0, 100), launches: this.launches.slice(0, 40), log: this.log.slice(0, 100)
    };
  }
}

module.exports = { Bot };
