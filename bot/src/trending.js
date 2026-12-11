// Finds pump.fun coins that are trending right now and gathers what is needed to judge them.
// Sources: GeckoTerminal (trending pools and their last-hour trading), DexScreener (website / X /
// Telegram links) and RugCheck (holders, linked insider wallets, danger flags). Solana itself is
// read by the bot to confirm the pool is pump.fun's own and how much SOL is in it.
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const WSOL = 'So11111111111111111111111111111111111111112';
const PUMP_DEXES = { pumpswap: 'pumpswap', 'pump-fun': 'curve' }; // GeckoTerminal dex id -> our phase
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJson(url, tries = 3) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    let r;
    try { r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); }
    catch (e) { if (i < tries - 1) { await sleep(2000); continue; } throw new Error(`${host} did not answer`); }
    if (r.status === 429) { if (i < tries - 1) await sleep(10000 * (i + 1)); continue; } // free plans limit requests per minute
    if (!r.ok) throw new Error(`${host} answered ${r.status}`);
    return r.json();
  }
  throw new Error(`${host} is busy right now (too many requests). Try again in a minute.`);
}

// pump.fun coins (on the curve or graduated to PumpSwap, priced in SOL) on GeckoTerminal's
// trending lists for the last hour and the last 5 minutes, in trending order.
async function findTrending() {
  const out = new Map();
  for (const [i, duration] of ['1h', '5m'].entries()) {
    if (i) await sleep(2500);
    const j = await getJson(`${GT}/trending_pools?page=1&duration=${duration}&include=base_token`);
    const tokens = new Map((j.included || []).filter(x => x.type === 'token').map(x => [x.id, x.attributes || {}]));
    for (const p of j.data || []) {
      const rel = p.relationships || {}, a = p.attributes || {};
      const phase = PUMP_DEXES[rel.dex?.data?.id];
      const baseId = String(rel.base_token?.data?.id || '');
      if (!phase || rel.quote_token?.data?.id !== 'solana_' + WSOL || !baseId.startsWith('solana_')) continue;
      const mint = baseId.slice(7);
      if (out.has(mint)) continue;
      const t = tokens.get(baseId) || {}, h1 = (a.transactions || {}).h1 || {};
      const symbol = String(t.symbol || String(a.name || '').split(' / ')[0] || mint.slice(0, 6)).slice(0, 24);
      out.set(mint, {
        mint, pool: String(a.address || ''), phase, symbol, name: String(t.name || symbol).slice(0, 60),
        createdAt: Date.parse(a.pool_created_at) || null,
        mcapUsd: Number(a.market_cap_usd || a.fdv_usd) || null,
        change1h: Number((a.price_change_percentage || {}).h1) || 0,
        traders1h: Number(h1.unique_traders ?? (Number(h1.buyers) || 0) + (Number(h1.sellers) || 0)) || 0,
        buyers1h: Number(h1.buyers ?? h1.buys) || 0,
        sellers1h: Number(h1.sellers ?? h1.sells) || 0
      });
    }
  }
  return [...out.values()];
}

// Website / X / Telegram links that DexScreener lists for the coin.
async function socialLinks(mint) {
  const j = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, 2);
  const found = new Set();
  for (const p of j.pairs || []) {
    if (p.baseToken?.address !== mint) continue;
    for (const w of p.info?.websites || []) if (/^https?:\/\//i.test(w.url || '')) found.add('website');
    for (const s of p.info?.socials || []) if (s.type) found.add(s.type === 'twitter' ? 'X' : String(s.type));
  }
  return [...found];
}

// RugCheck's report, boiled down: top 10 real holders (pools and lockers left out), linked insider
// wallets, danger flags, and whether mint or freeze authority is still switched on.
async function safetyReport(mint) {
  const d = await getJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, 2);
  const known = d.knownAccounts || {};
  const pools = new Set();
  for (const m of d.markets || []) [m.pubkey, m.liquidityA, m.liquidityB, m.liquidityAAccount, m.liquidityBAccount].forEach(x => x && pools.add(x));
  const isPool = h => pools.has(h.address) || pools.has(h.owner) || ['AMM', 'LOCKER'].includes(known[h.owner]?.type) || ['AMM', 'LOCKER'].includes(known[h.address]?.type);
  const holders = (d.topHolders || []).filter(h => !isPool(h)).sort((a, b) => (b.pct || 0) - (a.pct || 0));
  const supply = Number(d.token?.supply) || 0;
  return {
    top10Pct: holders.slice(0, 10).reduce((s, h) => s + (Number(h.pct) || 0), 0),
    insiderPct: supply ? (d.insiderNetworks || []).reduce((s, n) => s + (Number(n.currentHolding) || 0), 0) / supply * 100 : 0,
    danger: (d.risks || []).filter(r => r.level === 'danger').map(r => String(r.name)),
    rugged: !!d.rugged,
    authorityOn: !!(d.token?.mintAuthority || d.token?.freezeAuthority),
    holders: Number(d.totalHolders) || null
  };
}

module.exports = { findTrending, socialLinks, safetyReport };
