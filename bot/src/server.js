// JakuziCrypto: password-protected control panel + pump.fun bot.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Keypair } = require('@solana/web3.js');
const bs58 = require('bs58').default || require('bs58');
const { Bot } = require('./bot');

const PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const HOST = process.env.HOST || '127.0.0.1';
// Cloud hosts route traffic through their own proxy; trust its forwarded address for login rate limits.
const clientIp = req => (process.env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
const PORT = Number(process.env.PORT) || 3000;
const RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

if (PASSWORD.length < 10) {
  console.error('Set DASHBOARD_PASSWORD in bot/.env (at least 10 characters).');
  process.exit(1);
}

// The wallet key comes from the panel (saved in data/wallet.key) or from WALLET_PRIVATE_KEY in .env.
const WALLET_FILE = path.join(__dirname, '..', 'data', 'wallet.key');
function parseKey(raw) {
  raw = String(raw || '').trim();
  const kp = Keypair.fromSecretKey(raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw));
  return kp;
}
let keypair = null, walletSource = null;
try {
  if (fs.existsSync(WALLET_FILE)) { keypair = parseKey(fs.readFileSync(WALLET_FILE, 'utf8')); walletSource = 'panel'; }
} catch (e) { console.error('The saved wallet key in data/wallet.key is not valid; ignoring it.'); }
if (!keypair && (process.env.WALLET_PRIVATE_KEY || '').trim()) {
  try { keypair = parseKey(process.env.WALLET_PRIVATE_KEY); walletSource = 'env'; }
  catch (e) { console.error('WALLET_PRIVATE_KEY in bot/.env is not a valid Solana private key.'); process.exit(1); }
}
if (!keypair) console.log('No wallet connected yet: the bot runs in test mode until you add one in the panel.');

let proxyAgent = null;
if (process.env.HTTPS_PROXY) {
  const { HttpsProxyAgent } = require('https-proxy-agent');
  proxyAgent = new HttpsProxyAgent(process.env.HTTPS_PROXY);
}

const bot = new Bot({ rpcUrl: RPC, keypair, proxyAgent });
bot.walletSource = walletSource;
bot.run();

// ---------- auth ----------
const sessions = new Map(); // token -> expiry
const attempts = new Map(); // ip -> [times]
const SESSION_MS = 7 * 24 * 3600 * 1000;

function checkPassword(given) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function authed(req) {
  const t = getCookie(req, 'jc_session');
  const exp = t && sessions.get(t);
  if (!exp || exp < Date.now()) { if (t) sessions.delete(t); return false; }
  return true;
}
function tooManyAttempts(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter(t => now - t < 10 * 60000);
  attempts.set(ip, list);
  return list.length >= 5;
}

// ---------- http ----------
const PUBLIC = path.join(__dirname, '..', 'public');
const send = (res, code, body, type = 'application/json', extra = {}) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const page = (res, file) => send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), 'text/html; charset=utf-8');
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!(req.headers['content-type'] || '').includes('application/json')) return reject(new Error('Expected JSON'));
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Bad JSON')); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = clientIp(req);
  try {
    if (req.method === 'GET' && url.pathname === '/login') return page(res, 'login.html');
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (tooManyAttempts(ip)) return send(res, 429, { error: 'Too many tries. Wait 10 minutes.' });
      const body = await readJson(req);
      if (!checkPassword(body.password || '')) {
        attempts.get(ip).push(Date.now());
        return send(res, 401, { error: 'Wrong password.' });
      }
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, Date.now() + SESSION_MS);
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return send(res, 200, { ok: true }, 'application/json', {
        'set-cookie': `jc_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`
      });
    }

    if (!authed(req)) {
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) { res.writeHead(302, { location: '/login' }); return res.end(); }
      return send(res, 401, { error: 'Not signed in' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/pump')) return page(res, 'app.html');
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, bot.snapshot());
    if (req.method === 'POST') {
      const body = await readJson(req);
      switch (url.pathname) {
        case '/api/logout': sessions.delete(getCookie(req, 'jc_session')); return send(res, 200, { ok: true }, 'application/json', { 'set-cookie': 'jc_session=; Path=/; Max-Age=0' });
        case '/api/settings': bot.updateSettings(body); return send(res, 200, { ok: true });
        case '/api/start': bot.start(); return send(res, 200, { ok: true });
        case '/api/stop': bot.stop(); return send(res, 200, { ok: true });
        case '/api/trending': bot.startTrending(); return send(res, 200, { ok: true });
        case '/api/kill': await bot.kill(); return send(res, 200, { ok: true });
        case '/api/close': await bot.closeOne(String(body.mint)); return send(res, 200, { ok: true });
        case '/api/wallet': {
          let kp;
          try { kp = parseKey(body.key); } catch (e) { throw new Error('That is not a valid Solana private key. In Phantom: Settings > Manage Accounts > your account > Show Private Key.'); }
          bot.setWallet(kp);
          fs.mkdirSync(path.dirname(WALLET_FILE), { recursive: true });
          fs.writeFileSync(WALLET_FILE, String(body.key).trim(), { mode: 0o600 });
          bot.walletSource = 'panel';
          return send(res, 200, { ok: true, wallet: bot.wallet });
        }
        case '/api/wallet/remove': {
          if (bot.walletSource === 'env') throw new Error('This wallet is set in the server file bot/.env (WALLET_PRIVATE_KEY). Remove it there.');
          bot.setWallet(null);
          if (fs.existsSync(WALLET_FILE)) fs.unlinkSync(WALLET_FILE);
          bot.walletSource = null;
          return send(res, 200, { ok: true });
        }
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`JakuziCrypto control panel: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (keypair) console.log('Wallet: ' + keypair.publicKey.toBase58());
});
