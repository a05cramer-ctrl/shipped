// Test doubles. No network anywhere.
//   - the database is the REAL src/db.js on PGlite (Postgres in WASM, in memory);
//   - FakeChain is a tiny ledger: it decodes the very transactions the code signs and applies
//     them (SOL transfers with signer checks, SPL burns, a made-up "collect" program standing in
//     for pump.fun and a made-up swap program standing in for a Jupiter route);
//   - fakePump stands in for src/pump.cjs at run time, but launchInstructions is the REAL one
//     (real pump SDK, offline) fed with a made-up Global account;
//   - FakeJupiter returns real signable swap transactions the ledger understands.

import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import bs58 from 'bs58';
import BN from 'bn.js';
import { PGlite } from '@electric-sql/pglite';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { makeStore } from '../src/db.js';
import { ataAddress } from '../src/tx.js';
import { SOL_MINT, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/constants.js';
import pumpCjs from '../src/pump.cjs';
import { makeAppStore } from '../src/appstore.js';

export const SEED = 'ab'.repeat(32); // obviously fake
export const SECRET = 'cron-secret-for-tests';
export const TX_FEE = 5_000n;
export const ATA_RENT = 2_039_280n;
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
export const FAKE_PUMP_PROGRAM = Keypair.fromSeed(Buffer.alloc(32, 7)).publicKey;
export const FAKE_SWAP_PROGRAM = Keypair.fromSeed(Buffer.alloc(32, 11)).publicKey;

export const wallet = (label) => Keypair.fromSeed(createHash('sha256').update(`w:${label}`).digest()).publicKey.toBase58();
/** A well-formed App Store id (10 digits, like real trackIds) for a label. */
export const appId = (label) => {
  const h = createHash('sha256').update(`app:${label}`).digest();
  return String(1_000_000_000 + (h.readUInt32BE(0) % 900_000_000));
};
export const mintOf = (label) => Keypair.fromSeed(createHash('sha256').update(`mint:${label}`).digest()).publicKey.toBase58();

export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  return { start, now: () => t, sleep: async (ms) => { t += ms; }, tick: (ms) => { t += ms; } };
}

// ---- the made-up pump.fun Global account (field names as in the SDK's Global) ------------------
export function fakeGlobal() {
  const k = (n) => Keypair.fromSeed(Buffer.alloc(32, n)).publicKey;
  return {
    initialized: true,
    authority: k(1),
    feeRecipient: k(2),
    feeRecipients: [k(3), k(4)],
    reservedFeeRecipient: k(5),
    reservedFeeRecipients: [],
    buybackFeeRecipients: [],
    initialVirtualTokenReserves: new BN('1073000000000000'),
    initialVirtualSolReserves: new BN('30000000000'),
    initialRealTokenReserves: new BN('793100000000000'),
    tokenTotalSupply: new BN('1000000000000000'),
    feeBasisPoints: new BN(95),
    creatorFeeBasisPoints: new BN(30),
    mayhemModeEnabled: false,
    whitelistedQuoteMints: [],
    creatorFeeConfigurable: false,
    maxConfigurableCreatorFeeBps: new BN(0),
    isHolderRewardEnabled: false,
    initialVirtualQuoteReserves: new BN(0),
  };
}

// ---- database ------------------------------------------------------------------------------
let pg = null;
export async function freshStore() {
  if (!pg) pg = new PGlite();
  const tables = await pg.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  for (const t of tables.rows) await pg.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`);
  const exec = {
    statements: 0,
    async query(text, params = []) {
      exec.statements += 1;
      if (/;\s*\S/.test(text)) throw new Error('more than one statement in a call'); // Neon HTTP would refuse too
      const r = await pg.query(text, params);
      return r.rows;
    },
  };
  const store = makeStore(exec);
  store.raw = (text, params) => exec.query(text, params);
  return store;
}
export async function closeStore() {
  if (pg) await pg.close();
  pg = null;
}

const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

// ---- chain ---------------------------------------------------------------------------------
export class FakeChain {
  constructor({ clock } = {}) {
    this.clock = clock || fakeClock();
    this.baseHeight = 250_000_000;
    this.sol = new Map();
    this.tokens = new Map(); // `${mint}|${owner}` -> raw
    this.mints = new Map(); // mint -> { program, decimals }
    this.creatorFees = new Map(); // vault -> lamports waiting at pump.fun
    this.blockhashes = new Map();
    this.landed = new Map(); // sig -> { err, slot, sol, token, keys, numSigners }
    this.unreadable = new Set();
    this.sent = [];
    this.onSend = null; // (info) => 'drop' | 'reject' | 'fail-on-chain' | undefined
    this.held = new Map();
  }
  addMint(mint, program = TOKEN_2022_PROGRAM, decimals = 6) {
    this.mints.set(mint, { program, decimals });
  }
  fund(address, lamports) {
    this.sol.set(address, (this.sol.get(address) || 0n) + BigInt(lamports));
  }
  balance(address) {
    return this.sol.get(address) || 0n;
  }
  token(mint, owner) {
    return this.tokens.get(`${mint}|${owner}`) || 0n;
  }
  height() {
    return this.baseHeight + Math.floor((this.clock.now() - this.clock.start) / 400);
  }
  async _call() {
    this.clock.tick(10);
  }
  _account(address) {
    const m = this.mints.get(address);
    if (m) {
      const data = Buffer.alloc(82);
      data[44] = m.decimals;
      data[45] = 1;
      return { owner: m.program, lamports: 1_461_600n, data };
    }
    return null;
  }
  async getBalance(a) { await this._call(); return this.balance(a); }
  async getAccount(a) { await this._call(); return this._account(a); }
  async getAccounts(list) { await this._call(); return list.map((a) => this._account(a)); }
  async blockHeight(c = 'confirmed') { await this._call(); return c === 'finalized' ? this.height() - 32 : this.height(); }
  async latestBlockhash() {
    await this._call();
    const blockhash = bs58.encode(randomBytes(32));
    const lastValidBlockHeight = this.height() + 150;
    this.blockhashes.set(blockhash, lastValidBlockHeight);
    return { blockhash, lastValidBlockHeight };
  }
  async sigStatuses(sigs) {
    await this._call();
    return sigs.map((s) => (this.landed.has(s) ? { confirmed: true, err: this.landed.get(s).err, slot: 1 } : null));
  }
  async txEffect(sig, owner, mint) {
    await this._call();
    const t = this.landed.get(sig);
    if (!t || t.err || this.unreadable.has(sig)) return null;
    return { sol: t.sol.get(owner) || 0n, token: t.token.get(`${mint}|${owner}`) || 0n, rent: 0n };
  }
  async getTransaction(sig) {
    await this._call();
    const t = this.landed.get(sig);
    if (!t) return null;
    return { meta: { err: t.err, loadedAddresses: { writable: [], readonly: [] } }, transaction: { message: { accountKeys: t.keys, header: { numRequiredSignatures: t.numSigners } } } };
  }
  async tokenBalance(ata) {
    await this._call();
    for (const [k, v] of this.tokens) {
      const [mint, owner] = k.split('|');
      if (ataAddress(mint, owner, this.mints.get(mint).program) === ata) return v;
    }
    return 0n;
  }
  async mintInfo(address) {
    await this._call();
    const m = this.mints.get(address);
    return m ? { program: m.program, decimals: m.decimals } : null;
  }

  decode(raw) {
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, 'base64'));
    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const header = tx.message.header;
    const instructions = tx.message.compiledInstructions.map((ix) => ({
      program: keys[ix.programIdIndex],
      keys: ix.accountKeyIndexes.map((i) => keys[i]),
      signers: ix.accountKeyIndexes.filter((i) => i < header.numRequiredSignatures).map((i) => keys[i]),
      data: Buffer.from(ix.data),
    }));
    const message = tx.message.serialize();
    const verified = tx.signatures.every((s, i) => {
      if (!s.some((b) => b !== 0)) return false;
      return verifySig(message, s, tx.message.staticAccountKeys[i]);
    });
    return { sig: bs58.encode(tx.signatures[0]), keys, payer: keys[0], instructions, blockhash: tx.message.recentBlockhash, numSigners: header.numRequiredSignatures, verified };
  }

  _apply(info) {
    const sol = new Map(this.sol);
    const tokens = new Map(this.tokens);
    const fees = new Map(this.creatorFees);
    const dSol = new Map();
    const dToken = new Map();
    const lam = (a) => sol.get(a) || 0n;
    const add = (a, n) => {
      if (lam(a) + n < 0n) throw new Error('insufficient lamports');
      sol.set(a, lam(a) + n);
      dSol.set(a, (dSol.get(a) || 0n) + n);
    };
    const credit = (mint, owner, n) => {
      const k = `${mint}|${owner}`;
      const next = (tokens.get(k) || 0n) + n;
      if (next < 0n) throw new Error('insufficient tokens');
      tokens.set(k, next);
      dToken.set(k, (dToken.get(k) || 0n) + n);
    };
    add(info.payer, -TX_FEE * BigInt(info.numSigners));
    for (const ix of info.instructions) {
      if (ix.program === COMPUTE_BUDGET) continue;
      if (ix.program === SystemProgram.programId.toBase58()) {
        if (ix.data.readUInt32LE(0) !== 2) throw new Error('unsupported system instruction');
        const [from, to] = ix.keys;
        if (!ix.signers.includes(from)) throw new Error('transfer not signed by its source');
        const n = ix.data.readBigUInt64LE(4);
        add(from, -n);
        add(to, n);
      } else if (ix.program === FAKE_PUMP_PROGRAM.toBase58()) {
        const vault = ix.keys[0];
        if (!ix.signers.includes(vault)) throw new Error('collect not signed by the creator');
        const n = fees.get(vault) || 0n;
        fees.set(vault, 0n);
        add(vault, n);
      } else if (ix.program === FAKE_SWAP_PROGRAM.toBase58()) {
        const [user, mint] = ix.keys;
        if (!ix.signers.includes(user)) throw new Error('swap not signed');
        add(user, -ix.data.readBigUInt64LE(1));
        credit(mint, user, ix.data.readBigUInt64LE(9));
      } else if (ix.program === TOKEN_PROGRAM || ix.program === TOKEN_2022_PROGRAM) {
        if (ix.data[0] !== 8) throw new Error('unsupported token instruction');
        const [account, mint, owner] = ix.keys;
        if (!ix.signers.includes(owner)) throw new Error('burn not signed');
        if (ataAddress(mint, owner, ix.program) !== account) throw new Error('burn from a foreign account');
        credit(mint, owner, -ix.data.readBigUInt64LE(1));
      } else {
        throw new Error(`unknown program ${ix.program}`);
      }
    }
    if ([...sol].some(([a, v]) => v > 0n && v < 890_880n && dSol.has(a))) throw new Error('account would not be rent exempt');
    this.sol = sol;
    this.tokens = tokens;
    this.creatorFees = fees;
    return { sol: dSol, token: dToken };
  }

  landHeld(sig) {
    const info = this.held.get(sig);
    this.held.delete(sig);
    this.landed.set(sig, { err: null, ...this._apply(info), keys: info.keys, numSigners: info.numSigners });
  }

  async sendRaw(raw) {
    await this._call();
    const info = this.decode(raw);
    if (this.landed.has(info.sig) || this.held.has(info.sig)) return info.sig;
    const action = this.onSend ? this.onSend(info) : undefined;
    this.sent.push(info);
    if (action === 'drop') {
      this.held.set(info.sig, info);
      return info.sig;
    }
    if (action === 'reject') {
      const err = new Error('rpc sendTransaction: -32002: Transaction simulation failed');
      err.rpcCode = -32002;
      throw err;
    }
    if (!info.verified) throw Object.assign(new Error('rpc sendTransaction: -32003: signature verification failed'), { rpcCode: -32003 });
    const lastValid = this.blockhashes.get(info.blockhash);
    if (lastValid === undefined || this.height() > lastValid) throw Object.assign(new Error('rpc sendTransaction: -32002: Blockhash not found'), { rpcCode: -32002 });
    if (action === 'fail-on-chain') {
      this.landed.set(info.sig, { err: { InstructionError: [0, 'Custom'] }, sol: new Map(), token: new Map(), keys: info.keys, numSigners: info.numSigners });
      return info.sig;
    }
    let effect;
    try {
      effect = this._apply(info);
    } catch (err) {
      throw Object.assign(new Error(`rpc sendTransaction: -32002: Transaction simulation failed: ${err.message}`), { rpcCode: -32002 });
    }
    this.landed.set(info.sig, { err: null, ...effect, keys: info.keys, numSigners: info.numSigners });
    return info.sig;
  }

  /** The user's wallet signs a launch transaction and it lands: the mint appears. */
  landLaunch(rawPartial, userKeypair) {
    const tx = VersionedTransaction.deserialize(Buffer.from(rawPartial, 'base64'));
    tx.sign([userKeypair]);
    const info = this.decode(Buffer.from(tx.serialize()).toString('base64'));
    if (!info.verified) throw new Error('launch not fully signed');
    const mint = info.keys[1];
    this.addMint(mint);
    this.landed.set(info.sig, { err: null, sol: new Map(), token: new Map(), keys: info.keys, numSigners: info.numSigners });
    return { sig: info.sig, mint };
  }
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
function verifySig(message, sig, key) {
  const pub = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(key.toBytes())]), format: 'der', type: 'spki' });
  return cryptoVerify(null, Buffer.from(message), pub, Buffer.from(sig));
}

// ---- pump.fun --------------------------------------------------------------------------------
export function fakePump(chain, { global = fakeGlobal() } = {}) {
  const creators = new Map(); // mint -> creator
  return {
    creators,
    launchInstructions: pumpCjs.launchInstructions,
    async globals() {
      return { global, feeConfig: null };
    },
    async state(mint) {
      const creator = creators.get(mint);
      if (!creator) return { curve: null, pool: null };
      return { curve: { creator, complete: false, creatorFee: 0n, solQuote: true }, pool: null };
    },
    async creatorWaiting(vault) {
      return chain.creatorFees.get(vault) || 0n;
    },
    async collectInstructions({ vault }) {
      return [[new TransactionInstruction({ programId: FAKE_PUMP_PROGRAM, keys: [{ pubkey: new PublicKey(vault), isSigner: true, isWritable: true }], data: Buffer.alloc(1) })]];
    },
  };
}

// ---- Jupiter ---------------------------------------------------------------------------------
export class FakeJupiter {
  constructor(chain) {
    this.chain = chain;
    this.rate = 1000; // raw tokens per lamport
    this.caps = new Map();
    this.capCalls = 0;
  }
  async quote({ inputMint, outputMint, amount }) {
    if (inputMint !== SOL_MINT) return null;
    return { inputMint, outputMint, inAmount: String(amount), outAmount: String(BigInt(amount) * BigInt(this.rate)) };
  }
  async swapTransaction({ quote, user }) {
    const { blockhash, lastValidBlockHeight } = await this.chain.latestBlockhash();
    const ix = new TransactionInstruction({
      programId: FAKE_SWAP_PROGRAM,
      keys: [
        { pubkey: new PublicKey(user), isSigner: true, isWritable: true },
        { pubkey: new PublicKey(quote.outputMint), isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from([0]), u64(quote.inAmount), u64(quote.outAmount)]),
    });
    const message = new TransactionMessage({ payerKey: new PublicKey(user), recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message();
    return { swapTransaction: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'), lastValidBlockHeight };
  }
  async marketCaps(mints) {
    this.capCalls += 1;
    return new Map(mints.filter((m) => this.caps.has(m)).map((m) => [m, this.caps.get(m)]));
  }
}

// ---- the App Store (Apple's iTunes Search API) -------------------------------------------------
/** One raw iTunes "software" result, the way itunes.apple.com/lookup answers it. */
export function itunesResult(id, o = {}) {
  return {
    wrapperType: 'software',
    kind: 'software',
    trackId: Number(id),
    trackName: o.name ?? 'Daft App',
    artistId: o.developerId ?? 284882218,
    artistName: o.developer ?? 'Daft Labs Inc.',
    sellerName: o.sellerName ?? 'Daft Labs Incorporated',
    ...(o.sellerUrl === null ? {} : { sellerUrl: o.sellerUrl ?? 'https://daftlabs.example/' }),
    artworkUrl60: `https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/${id}/AppIcon-60x60bb.jpg`,
    artworkUrl100: `https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/${id}/AppIcon-100x100bb.jpg`,
    ...(o.icon === null ? {} : { artworkUrl512: o.icon ?? `https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/${id}/AppIcon-512x512bb.jpg` }),
    primaryGenreName: o.genre ?? 'Music',
    averageUserRating: o.rating ?? 4.71234,
    userRatingCount: o.ratings ?? 125_000,
    formattedPrice: o.price ?? 'Free',
    bundleId: o.bundleId ?? 'com.daftlabs.app',
    description: o.description ?? 'Make music with robots.',
    releaseNotes: o.releaseNotes ?? 'Bug fixes.',
    version: o.version ?? '3.2.1',
    trackViewUrl: `https://apps.apple.com/us/app/daft-app/id${id}?uo=4`,
    releaseDate: o.released ?? '2015-06-30T07:00:00Z',
    currentVersionReleaseDate: '2026-11-20T08:00:00Z',
  };
}

/**
 * A fetch that answers like itunes.apple.com. `us` / `gb` map id -> raw result (itunesResult);
 * `search` is the raw result list for any search; `down` makes every call fail like a network
 * error; `status` makes every call answer that HTTP status.
 */
export function fakeItunes({ us = new Map(), gb = new Map(), search = [], down = false, status = 200 } = {}) {
  const f = {
    us, gb, search, down, status, calls: [],
    async fetchImpl(url, init = {}) {
      f.calls.push({ url, init });
      if (f.down) throw new TypeError('fetch failed');
      const u = new URL(url);
      if (u.hostname !== 'itunes.apple.com') throw new Error(`unexpected ${url}`);
      const body = (results) => ({ ok: f.status === 200, status: f.status, text: async () => JSON.stringify({ resultCount: results.length, results }) });
      if (u.pathname === '/lookup') {
        const store = u.searchParams.get('country') === 'gb' ? f.gb : f.us;
        const r = store.get(u.searchParams.get('id'));
        return body(r ? [r] : []);
      }
      if (u.pathname === '/search') return body(f.search);
      throw new Error(`unexpected ${url}`);
    },
    lookups: () => f.calls.filter((c) => c.url.includes('/lookup')).length,
  };
  return f;
}

/** The REAL App Store client on a fake iTunes. `.itunes` is the fake (to change answers). */
export function fakeAppStore(opts = {}) {
  const itunes = fakeItunes(opts);
  return Object.assign(makeAppStore({ fetchImpl: itunes.fetchImpl }), { itunes });
}

/** Stands in for makeWeb(): pages = Map url -> text, or an Error with .reason to throw. */
export function fakeWeb(pages = new Map()) {
  return {
    pages,
    calls: [],
    async fetchText(url) {
      this.calls.push(url);
      const p = pages.get(url);
      if (p instanceof Error) throw p;
      if (p === undefined) throw Object.assign(new Error('bad_status: status 404'), { reason: 'bad_status' });
      return { url, status: 200, text: p };
    },
  };
}

export const fakeIpfs = () => ({
  uploads: [],
  async uploadCoin({ app, symbol, siteUrl }) {
    if (!app.icon) throw new Error('no icon');
    this.uploads.push({ app, symbol, siteUrl });
    return { image: 'https://ipfs.io/ipfs/bafyimage', uri: `https://ipfs.io/ipfs/bafymeta${this.uploads.length}`, metadata: {} };
  },
});

// ---- handlers ------------------------------------------------------------------------------
export function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(b) { this.body = b === undefined ? null : JSON.parse(b); },
  };
}

export async function call(handler, req) {
  const res = fakeRes();
  await handler({ method: 'GET', headers: {}, url: '/', ...req }, res);
  return res;
}
