// The trading bot: watches new pump.fun launches, checks them, buys, tracks and sells.
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { Chain } = require('./chain');

const FEED_URL = 'wss://pumpportal.fun/api/data';
const DATA_FILE = path.join(__dirname, '..', 'data', 'state.json');
const SUPPLY = 1e9; // every pump.fun coin has 1 billion tokens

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
  }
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
    this.load();
    if (!this.keypair) this.settings.testMode = true;
  }

  // ---------- persistence ----------
  load() {
    try {
      const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      this.settings = { ...this.settings, ...s.settings, checks: { ...this.settings.checks, ...(s.settings || {}).checks } };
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
      mint: m.mint, name: m.name, symbol: m.symbol, curveKey: m.bondingCurveKey, phase: 'curve',
      status: 'buying', test: s.testMode, boughtAt: Date.now(), costSol: 0, costUsd: 0, tokens: 0,
      entryPrice: 0, price: 0, x: 1, peakX: 1, sellTries: 0
    };
    this.positions.push(pos);
    try {
      if (s.testMode) {
        // Price the pretend buy from the coin's real curve on Solana, read just before.
        let r = m.curve && !m.curve.complete ? { ...m.curve, phase: 'curve' } : null;
        if (!r) [r] = [...(await this.chain.reserves([pos])).values()];
        if (!r) throw new Error('could not read the coin price');
        pos.tokens = Math.min(Chain.simBuy(r, buySol), r.realTok ?? Infinity);
        pos.costSol = buySol;
      } else {
        // Keep a little SOL back for fees and the token account each new coin needs.
        if (this.walletSol != null && this.walletSol < buySol + 0.02) throw new Error(`wallet has ${this.walletSol.toFixed(4)} SOL, not enough to buy`);
        const before = await this.chain.solBalance(this.wallet);
        pos.buySig = await this.chain.trade(this.keypair, {
          action: 'buy', mint: m.mint, amount: buySol, denominatedInSol: 'true',
          slippage: s.slippagePct, priorityFee: s.priorityFeeSol, pool: 'pump'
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
      pos.status = 'open';
      this.stats.bought++;
      this.note(`${pos.test ? '[TEST] ' : ''}Bought ${m.symbol} (${m.name}) for ${pos.costSol.toFixed(4)} SOL ($${pos.costUsd.toFixed(2)})`, 'trade');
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
      let reason = null;
      if (p.x >= s.takeProfitX) reason = `take profit at ${p.x.toFixed(2)}x`;
      else if (s.stopLossPct > 0 && p.x <= 1 - s.stopLossPct / 100) reason = `stop loss at ${p.x.toFixed(2)}x`;
      else if (s.maxHoldMinutes > 0 && Date.now() - p.boughtAt >= s.maxHoldMinutes * 60000) reason = `time limit (${s.maxHoldMinutes} min)`;
      if (reason) this.sell(p, reason);
    }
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
        proceedsSol = Chain.simSell(r, p.tokens);
      } else {
        const before = await this.chain.solBalance(this.wallet);
        p.sellSig = await this.chain.trade(this.keypair, {
          action: 'sell', mint: p.mint, amount: '100%', denominatedInSol: 'false',
          slippage: Math.min(99, this.settings.slippagePct + p.sellTries * 10), priorityFee: this.settings.priorityFeeSol, pool: 'auto'
        });
        const after = await this.chain.solBalance(this.wallet);
        proceedsSol = Math.max(0, after - before);
      }
      const pnlSol = proceedsSol - p.costSol;
      const h = {
        mint: p.mint, name: p.name, symbol: p.symbol, test: p.test, boughtAt: p.boughtAt, soldAt: Date.now(),
        costSol: p.costSol, proceedsSol, pnlSol, pnlUsd: pnlSol * (this.solUsd || 0), x: p.x, peakX: p.peakX,
        reason, buySig: p.buySig, sellSig: p.sellSig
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
      pnl: { todayUsd: sum(mine.filter(h => h.soldAt >= start.getTime())), totalUsd: sum(mine), trades: mine.length, wins: mine.filter(h => h.pnlSol > 0).length },
      positions: this.positions.map(({ reserves, ...p }) => ({ ...p, valueUsd: p.tokens * p.price * (this.solUsd || 0) })),
      history: this.history.slice(0, 100), launches: this.launches.slice(0, 40), log: this.log.slice(0, 100)
    };
  }
}

module.exports = { Bot };
