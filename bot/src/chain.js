// Talks to Solana and PumpPortal: prices, balances, building and sending trades.
const { PublicKey, VersionedTransaction, Transaction, TransactionInstruction } = require('@solana/web3.js');

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMPSWAP = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TRADE_URL = 'https://pumpportal.fun/api/trade-local';

// Fees used only to estimate fills in test mode.
const CURVE_FEE = 0.0125;
const PUMPSWAP_FEE = 0.003;
const START_VIRTUAL_SOL = 30; // every normal pump.fun curve starts with 30 virtual SOL
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwuJCLjpYRn8Q5w4PpYV8zxGZM2xC', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);

class Chain {
  constructor(rpcUrl) {
    this.rpcUrl = rpcUrl;
    this.pools = new Map(); // mint -> { baseAcc, quoteAcc }
  }

  async rpc(method, params) {
    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10000)
    });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  }

  async accounts(keys) {
    const out = [];
    for (let i = 0; i < keys.length; i += 100) {
      const r = await this.rpc('getMultipleAccounts', [keys.slice(i, i + 100), { encoding: 'base64', commitment: 'processed' }]);
      out.push(...r.value.map(v => (v ? Buffer.from(v.data[0], 'base64') : null)));
    }
    return out;
  }

  static curveFor(mint) {
    return PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP)[0].toBase58();
  }

  static parseCurve(b) {
    if (!b || b.length < 49) return null; // not created or not readable yet
    return {
      tok: Number(b.readBigUInt64LE(8)) / 1e6, // virtual token reserves
      sol: Number(b.readBigUInt64LE(16)) / 1e9, // virtual SOL reserves
      realTok: Number(b.readBigUInt64LE(24)) / 1e6,
      realSol: Number(b.readBigUInt64LE(32)) / 1e9,
      complete: b[48] === 1
    };
  }

  // A normal pump.fun coin trades against SOL, and its curve always holds exactly 30 virtual SOL
  // more than the real SOL in it. Some coins break this (their curve holds no real SOL at all):
  // they are not priced in SOL the normal way, so the robot cannot value or trade them safely.
  static pricedInSol(r) {
    return !!r && Math.abs(r.sol - r.realSol - START_VIRTUAL_SOL) < 0.001;
  }

  // Reads a coin's curve, retrying briefly: a brand-new coin can take a moment to show up.
  async curve(key, tries = 6) {
    for (let i = 0; i < tries; i++) {
      const [b] = await this.accounts([key]).catch(() => [null]);
      const r = Chain.parseCurve(b);
      if (r) return r;
      await new Promise(res => setTimeout(res, 250));
    }
    return null;
  }

  // The PumpSwap pool pump.fun itself creates when a coin graduates (priced in SOL).
  static poolAddress(mint) {
    const m = new PublicKey(mint);
    const [auth] = PublicKey.findProgramAddressSync([Buffer.from('pool-authority'), m.toBuffer()], PUMP);
    return PublicKey.findProgramAddressSync(
      [Buffer.from('pool'), Buffer.alloc(2), auth.toBuffer(), m.toBuffer(), WSOL.toBuffer()], PUMPSWAP)[0].toBase58();
  }

  async poolFor(mint) {
    if (this.pools.has(mint)) return this.pools.get(mint);
    const [data] = await this.accounts([Chain.poolAddress(mint)]);
    if (!data) return null;
    const info = {
      baseAcc: new PublicKey(data.subarray(139, 171)).toBase58(),
      quoteAcc: new PublicKey(data.subarray(171, 203)).toBase58()
    };
    this.pools.set(mint, info);
    return info;
  }

  // Returns mint -> { sol, tok, price, phase } for each coin (sol/tok are pool reserves).
  async reserves(coins) {
    const result = new Map();
    const onCurve = coins.filter(c => c.phase !== 'pumpswap');
    if (onCurve.length) {
      const data = await this.accounts(onCurve.map(c => c.curveKey));
      onCurve.forEach((c, i) => {
        const r = Chain.parseCurve(data[i]);
        if (!r) return;
        if (r.complete) c.phase = 'pumpswap';
        else result.set(c.mint, { sol: r.sol, tok: r.tok, price: r.sol / r.tok, phase: 'curve' });
      });
    }
    const onSwap = coins.filter(c => c.phase === 'pumpswap');
    for (const c of onSwap) {
      const pool = await this.poolFor(c.mint).catch(() => null);
      if (!pool) continue;
      const [b, q] = await this.accounts([pool.baseAcc, pool.quoteAcc]);
      if (!b || !q) continue;
      const tok = Number(b.readBigUInt64LE(64)) / 1e6;
      const sol = Number(q.readBigUInt64LE(64)) / 1e9;
      result.set(c.mint, { sol, tok, price: sol / tok, phase: 'pumpswap' });
    }
    return result;
  }

  // Test-mode estimates using the pool's constant-product formula.
  static simBuy(r, solIn) {
    const fee = r.phase === 'curve' ? CURVE_FEE : PUMPSWAP_FEE;
    const s = solIn * (1 - fee);
    return r.tok - (r.sol * r.tok) / (r.sol + s);
  }
  static simSell(r, tokens) {
    const fee = r.phase === 'curve' ? CURVE_FEE : PUMPSWAP_FEE;
    return (r.sol - (r.sol * r.tok) / (r.tok + tokens)) * (1 - fee);
  }

  // Closes the wallet's EMPTY token accounts for one coin, returning their deposit (rent) to the
  // wallet. Accounts that still hold any tokens are never touched. Returns the SOL got back.
  async closeEmptyTokenAccounts(keypair, mint) {
    const owner = keypair.publicKey;
    // Right after a sale the RPC can still show the old balance for a moment.
    let empty = [];
    for (let i = 0; i < 4; i++) {
      const r = await this.rpc('getTokenAccountsByOwner', [owner.toBase58(), { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      const all = r.value.filter(a => TOKEN_PROGRAMS.has(a.account.owner));
      empty = all.filter(a => a.account.data.parsed.info.tokenAmount.amount === '0');
      if (all.length && empty.length === all.length) break;
      await new Promise(res => setTimeout(res, 800));
    }
    if (!empty.length) return 0;
    const tx = new Transaction();
    for (const a of empty) {
      tx.add(new TransactionInstruction({
        programId: new PublicKey(a.account.owner),
        keys: [
          { pubkey: new PublicKey(a.pubkey), isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false }
        ],
        data: Buffer.from([9]) // CloseAccount
      }));
    }
    const { value } = await this.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    tx.recentBlockhash = value.blockhash;
    tx.feePayer = owner;
    tx.sign(keypair);
    const sig = await this.rpc('sendTransaction', [tx.serialize().toString('base64'), { encoding: 'base64', maxRetries: 3 }]);
    await this.confirm(sig);
    return empty.reduce((s, a) => s + a.account.lamports, 0) / 1e9;
  }

  async solBalance(owner) {
    const r = await this.rpc('getBalance', [owner, { commitment: 'confirmed' }]);
    return r.value / 1e9;
  }

  async tokenBalance(owner, mint) {
    const r = await this.rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return r.value.reduce((sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.uiAmountString || 0), 0);
  }

  // Builds a trade with PumpPortal, signs it with the local wallet and sends it.
  async trade(keypair, body) {
    const res = await fetch(TRADE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey: keypair.publicKey.toBase58(), ...body }),
      signal: AbortSignal.timeout(8000)
    });
    if (res.status !== 200) throw new Error(`PumpPortal ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const tx = VersionedTransaction.deserialize(new Uint8Array(await res.arrayBuffer()));
    tx.sign([keypair]);
    const raw = Buffer.from(tx.serialize()).toString('base64');
    const sig = await this.rpc('sendTransaction', [raw, { encoding: 'base64', skipPreflight: true, maxRetries: 3 }]);
    await this.confirm(sig);
    return sig;
  }

  async confirm(sig, timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = await this.rpc('getSignatureStatuses', [[sig]]).catch(() => null);
      const s = r && r.value[0];
      if (s) {
        if (s.err) throw new Error('Transaction failed on chain: ' + JSON.stringify(s.err));
        if (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized') return;
      }
      await new Promise(r => setTimeout(r, 700));
    }
    throw new Error('Transaction not confirmed in time');
  }
}

// Deposit a new token account needs (a Token-2022 account for a pump.fun coin is a bit bigger).
Chain.TOKEN_ACCOUNT_RENT = 0.00207;

module.exports = { Chain };
