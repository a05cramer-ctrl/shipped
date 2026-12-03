// The launch transaction against the REAL pump SDK (offline, with a made-up Global account),
// then the launch + confirm flow on the real database with a fake iTunes API, fake IPFS and chain.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import BN from 'bn.js';
import bs58 from 'bs58';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import pumpCjs from '../src/pump.cjs';
import { buildLaunchTx } from '../src/tx.js';
import { makeKeys } from '../src/keys.js';
import { confirmLaunch, prepareLaunch, validateLaunch } from '../src/launch.js';
import { TOKEN_2022_PROGRAM } from '../src/constants.js';
import { FakeChain, SEED, appId, closeStore, fakeClock, fakeGlobal, fakeAppStore, fakeIpfs, fakePump, freshStore, itunesResult } from './fakes.mjs';

const require = createRequire(import.meta.url);
const sdk = require('@pump-fun/pump-sdk');
const PUMP = sdk.PUMP_PROGRAM_ID.toBase58();
const keys = makeKeys(SEED);

test.after(closeStore);

function readString(buf, o) {
  const n = buf.readUInt32LE(o);
  return [buf.subarray(o + 4, o + 4 + n).toString('utf8'), o + 4 + n];
}

/** Decodes the partially signed launch transaction into what matters. */
function inspect(b64) {
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  const m = tx.message;
  const keysIn = m.staticAccountKeys.map((k) => k.toBase58());
  const ixs = m.compiledInstructions.map((ix) => ({ program: keysIn[ix.programIdIndex], keys: ix.accountKeyIndexes.map((i) => keysIn[i]), data: Buffer.from(ix.data) }));
  return { tx, m, keysIn, ixs };
}

async function build({ devBuy, app = appId('daft app') } = {}) {
  const user = Keypair.generate();
  const mint = Keypair.generate();
  const vault = keys.vault(app).publicKey;
  const global = fakeGlobal();
  const { instructions, tokens } = await pumpCjs.launchInstructions({
    global, mint: mint.publicKey, name: 'Daft Punk', symbol: 'DAFT', uri: 'https://ipfs.io/ipfs/bafymeta', creator: vault, user: user.publicKey, devBuyLamports: devBuy,
  });
  const blockhash = bs58.encode(Buffer.alloc(32, 9));
  const built = buildLaunchTx({ user: user.publicKey, mint, instructions, blockhash });
  return { user, mint, vault, global, tokens, built, ...inspect(built.tx) };
}

test('create_v2 with a dev buy: payer = launcher, creator = app vault, mint signed, the rest left for Phantom', async () => {
  const devBuy = 1_000_000_000n;
  const r = await build({ devBuy });
  assert.equal(r.m.header.numRequiredSignatures, 2);
  assert.equal(r.keysIn[0], r.user.publicKey.toBase58(), 'the launcher pays the fee');
  assert.equal(r.keysIn[1], r.mint.publicKey.toBase58());
  assert.ok(r.tx.signatures[0].every((b) => b === 0), 'the user signature is left for the wallet');
  assert.ok(r.tx.signatures[1].some((b) => b !== 0), 'the mint key signed');
  assert.ok(!r.keysIn.slice(0, 2).includes(r.vault.toBase58()), 'the app vault never has to sign the launch');
  assert.ok(r.built.bytes <= 1232, `fits one packet (${r.built.bytes} bytes)`);

  const pumpIxs = r.ixs.filter((ix) => ix.program === PUMP);
  assert.equal(pumpIxs.length, 2, 'create_v2 + buy');
  const [create, buy] = pumpIxs;
  // create_v2 args: discriminator(8) name symbol uri creator(32) mayhem(1) ...
  let o = 8;
  let name;
  let symbol;
  let uri;
  [name, o] = readString(create.data, o);
  [symbol, o] = readString(create.data, o);
  [uri, o] = readString(create.data, o);
  assert.deepEqual([name, symbol, uri], ['Daft Punk', 'DAFT', 'https://ipfs.io/ipfs/bafymeta']);
  assert.equal(new PublicKey(create.data.subarray(o, o + 32)).toBase58(), r.vault.toBase58(), 'coin creator = the app vault');
  assert.equal(create.data[o + 32], 0, 'not mayhem mode');
  assert.equal(create.keys[0], r.mint.publicKey.toBase58());
  assert.ok(create.keys.includes(r.user.publicKey.toBase58()));
  assert.ok(create.keys.includes(TOKEN_2022_PROGRAM), 'create_v2 mints under Token-2022');

  // the launcher's token account, under Token-2022
  const ata = getAssociatedTokenAddressSync(r.mint.publicKey, r.user.publicKey, true, new PublicKey(TOKEN_2022_PROGRAM)).toBase58();
  assert.ok(r.ixs.some((ix) => ix.program === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL' && ix.keys.includes(ata)));

  // buy args: discriminator(8) amount(u64) max_sol_cost(u64)
  const expected = sdk.getBuyTokenAmountFromSolAmount({ global: r.global, feeConfig: null, mintSupply: null, bondingCurve: null, amount: new BN(devBuy.toString()) });
  assert.equal(buy.data.readBigUInt64LE(8).toString(), expected.toString());
  assert.equal(r.tokens.toString(), expected.toString());
  assert.ok(r.tokens > 30_000_000_000_000n && r.tokens < 36_000_000_000_000n, 'about 3.4% of supply for 1 SOL');
  assert.equal(buy.data.readBigUInt64LE(16), devBuy + devBuy / 100n, 'max SOL cost = dev buy + 1%');
  assert.ok(buy.keys.includes(sdk.creatorVaultPda(r.vault).toBase58()), 'the buy pays creator fees into the app vault');
  assert.ok(buy.keys.includes(ata));
  assert.ok(buy.keys.includes(r.user.publicKey.toBase58()));

  // the user signs in the wallet: then the whole transaction verifies
  r.tx.sign([r.user]);
  assert.ok(r.tx.signatures.every((s) => s.some((b) => b !== 0)));
});

test('create_v2 without a dev buy: one pump.fun instruction, no token account', async () => {
  const r = await build({ devBuy: 0n });
  assert.equal(r.tokens, 0n);
  assert.equal(r.ixs.filter((ix) => ix.program === PUMP).length, 1);
  assert.ok(!r.ixs.some((ix) => ix.program === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'));
  assert.equal(r.m.header.numRequiredSignatures, 2);
});

test('dev buy amounts scale with SOL; 5 SOL still fits one packet', async () => {
  const small = await build({ devBuy: 10_000_000n });
  const big = await build({ devBuy: 5_000_000_000n });
  assert.ok(big.tokens > small.tokens * 100n && big.tokens < small.tokens * 500n);
  assert.ok(big.built.bytes <= 1232);
});

test('buildLaunchTx refuses instructions that would need another signer', async () => {
  const user = Keypair.generate();
  const mint = Keypair.generate();
  const other = Keypair.generate();
  const { instructions } = await pumpCjs.launchInstructions({ global: fakeGlobal(), mint: mint.publicKey, name: 'A', symbol: 'AA', uri: 'u', creator: other.publicKey, user: other.publicKey, devBuyLamports: 0n });
  assert.throws(() => buildLaunchTx({ user: user.publicKey, mint, instructions, blockhash: bs58.encode(Buffer.alloc(32, 1)) }), /exactly the user and the mint/);
});

function launchDeps(store, { us } = {}) {
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const appstore = fakeAppStore({
    us: us || new Map([
      [appId('daft app'), itunesResult(appId('daft app'), { name: 'Daft App' })],
      [appId('no icon'), { ...itunesResult(appId('no icon'), { name: 'No Icon', icon: null }), artworkUrl100: 'https://evil.example/x.jpg', artworkUrl60: undefined }],
      [appId('symbols'), itunesResult(appId('symbols'), { name: '!!' })],
    ]),
  });
  return { cfg: { siteUrl: 'https://useshipped.fun', seed: SEED }, keys, store, chain, pump: fakePump(chain), appstore, ipfs: fakeIpfs(), clock };
}

test('launch flow: pending reservation, 409 while it can still land, free again after expiry, live on confirm', async () => {
  const store = await freshStore();
  await store.ensureSchema();
  const deps = launchDeps(store);
  const id = appId('daft app');
  const user = Keypair.generate();
  const input = validateLaunch({ url: `https://apps.apple.com/us/app/daft-app/id${id}?uo=4`, ticker: 'daft', devBuySol: '0.5', user: user.publicKey.toBase58() });
  const out = await prepareLaunch(deps, input);
  assert.equal(out.ok, true);
  assert.equal(out.app.name, 'Daft App');
  assert.equal(out.app.developer, 'Daft Labs Inc.');
  assert.equal(out.vault, keys.vault(id).publicKey.toBase58());
  assert.equal(deps.ipfs.uploads[0].symbol, 'DAFT');
  const row = await store.getCoin(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.mint, out.mint);
  assert.equal(row.dev_buy, '500000000');
  assert.equal(row.developer, 'Daft Labs Inc.');

  await assert.rejects(prepareLaunch(deps, input), (e) => e.status === 409 && e.coin.status === 'pending');

  // the blockhash expires and the mint never appeared: the app is free again
  deps.clock.tick(400 * 200);
  const again = await prepareLaunch(deps, input);
  assert.notEqual(again.mint, out.mint);

  // the user signs, it lands, the site confirms by signature
  const landed = deps.chain.landLaunch(again.tx, user);
  assert.equal(landed.mint, again.mint);
  const c = await confirmLaunch(deps, landed.sig);
  assert.deepEqual(c, { ok: true, status: 'live', mint: again.mint, app: id });
  assert.equal((await store.getCoin(id)).create_sig, landed.sig);
  assert.deepEqual(await confirmLaunch(deps, landed.sig), { ok: true, status: 'live', mint: again.mint }, 'confirming twice is harmless');
  await assert.rejects(prepareLaunch(deps, input), (e) => e.status === 409 && e.coin.status === 'live');
  // the expired attempt can never replace a live coin
  assert.equal(await store.reserveLaunch({ appId: id, mint: 'x', ticker: 'X', name: 'X', image: null, uri: null, vault: 'v', launcher: 'l', devBuy: 0n, lastValid: 1, height: 10n ** 12n, now: 1 }), null);
});

test('launch flow: no ticker -> one from the app name; unknown app 404, no icon 422, App Store down 502; a stranger tx is not a launch', async () => {
  const store = await freshStore();
  await store.ensureSchema();
  const deps = launchDeps(store);
  const user = Keypair.generate().publicKey.toBase58();
  const mk = (label, ticker = 'AB') => validateLaunch({ url: `id${appId(label)}`, ticker, user });
  const auto = await prepareLaunch(deps, mk('daft app', ''));
  assert.equal(auto.ticker, 'DAFTAPP', 'the default ticker');
  assert.equal(deps.ipfs.uploads[0].symbol, 'DAFTAPP');
  await assert.rejects(prepareLaunch(deps, mk('symbols', null)), (e) => e.status === 400 && e.error === 'bad_ticker', 'a name with no letters needs a ticker');
  await assert.rejects(prepareLaunch(deps, mk('unknown')), (e) => e.status === 404 && e.error === 'app_not_found');
  await assert.rejects(prepareLaunch(deps, mk('no icon')), (e) => e.status === 422 && e.error === 'app_has_no_icon');
  deps.appstore.itunes.down = true;
  await assert.rejects(prepareLaunch(deps, mk('symbols')), (e) => e.status === 502 && e.error === 'appstore_unreachable');
  assert.equal(await store.getCoin(appId('symbols')), null, 'nothing reserved on failure');
  assert.equal(await store.getCoin(appId('no icon')), null);
  assert.deepEqual((await confirmLaunch(deps, bs58.encode(Buffer.alloc(64, 3)))).status, 'pending');
});
