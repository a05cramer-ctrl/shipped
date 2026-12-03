// The crank end to end: the real database (PGlite), a ledger that applies the very bytes the
// crank signs, fake pump.fun and Jupiter. No network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runCrank, settlePending } from '../src/crank.js';
import { makeKeys } from '../src/keys.js';
import { settleTx } from '../src/moves.js';
import { payNow } from '../src/payout.js';
import { TOKEN_2022_PROGRAM, VAULT_RENT_LAMPORTS } from '../src/constants.js';
import { FakeChain, FakeJupiter, SEED, TX_FEE, appId, closeStore, fakeClock, fakePump, freshStore, mintOf, wallet } from './fakes.mjs';

const keys = makeKeys(SEED);
const SOL = 1_000_000_000n;
const OPS = keys.ops().publicKey.toBase58();
const BURN = keys.burn().publicKey.toBase58();

test.after(closeStore);

async function world({ shippedMint = null } = {}) {
  const store = await freshStore();
  await store.ensureSchema();
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const pump = fakePump(chain);
  const jup = new FakeJupiter(chain);
  const cfg = { seed: SEED, cronSecret: 'x'.repeat(10), shippedMint, budgetMs: 45_000 };
  chain.fund(OPS, SOL / 10n);
  const deps = { cfg, keys, store, chain, pump, jup, clock };
  return { ...deps, deps, crank: () => runCrank(deps) };
}

async function liveCoin(w, label, { fees = 0n } = {}) {
  const id = appId(label);
  const mint = mintOf(label);
  const vault = keys.vault(id).publicKey.toBase58();
  await w.store.reserveLaunch({ appId: id, mint, ticker: label.toUpperCase().replace(/\W/g, '').slice(0, 10), name: label, image: null, uri: null, vault, launcher: wallet('launcher'), devBuy: 0n, lastValid: 1, height: 0, now: 1 });
  await w.store.markLive({ mint, now: 2 });
  w.pump.creators.set(mint, vault);
  w.chain.addMint(mint);
  if (fees) w.chain.creatorFees.set(vault, fees);
  return { id, mint, vault };
}

test('fees: collected into the app vault, credited 90/10, the 10% moved to the burn wallet; unclaimed 90% stays', async () => {
  const w = await world();
  const a = await liveCoin(w, 'daft punk', { fees: SOL });
  const s = await w.crank();
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.collect.length, 1);
  assert.equal(s.collect[0].kind, 'collect');
  assert.deepEqual(s.collect_settled, { confirmed: 1, pending: 0, lost: 0 });
  assert.deepEqual(s.distribute_settled, { confirmed: 1, pending: 0, lost: 0 });
  const coin = await w.store.getCoin(a.id);
  assert.equal(coin.fees_total, String(SOL));
  assert.equal(coin.app_share, String((SOL * 9n) / 10n));
  assert.equal(coin.burn_share, String(SOL / 10n));
  assert.equal(coin.burn_sent, String(SOL / 10n));
  assert.equal(coin.app_paid, '0');
  assert.equal(w.chain.balance(a.vault), (SOL * 9n) / 10n, 'the app share waits in the vault');
  assert.equal(w.chain.balance(BURN), SOL / 10n);
  assert.equal(w.chain.balance(OPS), SOL / 10n - 4n * TX_FEE, 'ops paid both transactions (2 signers each)');
  // the collect is signed by ops (payer) AND the vault
  const collectTx = w.chain.sent.find((t) => t.sig === s.collect[0].sig);
  assert.equal(collectTx.payer, OPS);
  assert.equal(collectTx.numSigners, 2);
  assert.ok(collectTx.keys.slice(0, 2).includes(a.vault));
  const fees = await w.store.fees(a.id, 10);
  assert.equal(fees.length, 1);
  assert.deepEqual([fees[0].collected, fees[0].app_share, fees[0].burn_share], [String(SOL), '900000000', '100000000']);

  // a second run finds nothing to do and changes nothing
  const before = w.chain.sent.length;
  const s2 = await w.crank();
  assert.equal(s2.ok, true);
  assert.equal(w.chain.sent.length, before);
  assert.deepEqual(await w.store.getCoin(a.id), { ...coin, checked_at: (await w.store.getCoin(a.id)).checked_at });
});

test('claimed app: the 90% is forwarded (vault keeps its rent); new fees are collected, split and forwarded in one run', async () => {
  const w = await world();
  const a = await liveCoin(w, 'app two', { fees: SOL });
  await w.crank();
  const payTo = wallet('app two payout');
  await w.store.setPayoutWallet({ appId: a.id, wallet: payTo, now: 10 });
  const s = await w.crank();
  assert.equal(s.distribute.length, 1, JSON.stringify(s));
  const first = (SOL * 9n) / 10n - VAULT_RENT_LAMPORTS;
  assert.equal(w.chain.balance(payTo), first);
  assert.equal(w.chain.balance(a.vault), VAULT_RENT_LAMPORTS);
  let coin = await w.store.getCoin(a.id);
  assert.equal(coin.app_paid, String(first));
  const p = await w.store.payouts(a.id, 10);
  assert.deepEqual([p.length, p[0].wallet, p[0].lamports, p[0].reason], [1, payTo, String(first), 'forward']);

  // more trading: 0.5 SOL of creator fees
  w.chain.creatorFees.set(a.vault, SOL / 2n);
  await w.crank();
  coin = await w.store.getCoin(a.id);
  assert.equal(coin.fees_total, String(SOL + SOL / 2n));
  assert.equal(coin.burn_sent, String(SOL / 10n + SOL / 20n));
  assert.equal(coin.app_paid, String(first + (SOL * 45n) / 100n));
  assert.equal(w.chain.balance(payTo), first + (SOL * 45n) / 100n);
  assert.equal(w.chain.balance(a.vault), VAULT_RENT_LAMPORTS, 'only the rent is left; it is still owed on paper');
  assert.equal(BigInt(coin.app_share) - BigInt(coin.app_paid), VAULT_RENT_LAMPORTS);
  assert.equal(w.chain.balance(BURN), (SOL * 15n) / 100n);
  // under 0.01 SOL owed: nothing is sent
  const n = w.chain.sent.length;
  await w.crank();
  assert.equal(w.chain.sent.length, n);
});

test('idempotent: a dropped collect is credited once when it lands; settling a verdict twice changes nothing', async () => {
  const w = await world();
  const a = await liveCoin(w, 'dropped', { fees: SOL });
  w.chain.onSend = (info) => (info.keys.includes(a.vault) && !w.chain.sent.length ? 'drop' : undefined);
  const s1 = await w.crank();
  assert.equal(s1.collect_settled.pending, 1);
  assert.equal((await w.store.getCoin(a.id)).fees_total, '0');
  assert.equal((await w.store.sentTxs()).length, 1);
  // a second run while it is still in the air sends no second collect for this vault
  w.chain.onSend = null;
  const s2 = await w.crank();
  assert.equal(s2.collect[0].note, 'another transaction of this vault is in the air');
  w.chain.landHeld(s1.collect[0].sig);
  const s3 = await w.crank();
  assert.equal(s3.reconciled.confirmed, 1);
  const coin = await w.store.getCoin(a.id);
  assert.equal(coin.fees_total, String(SOL));
  assert.equal(coin.burn_sent, String(SOL / 10n));
  // the very same verdict again, by hand
  const rows = await w.store.raw(`SELECT id::text AS id, kind, app_id, sig, raw, last_valid::text AS last_valid, state, lamports::text AS lamports, meta FROM shipped_txs ORDER BY id`);
  for (const row of rows) await settleTx({ ...w.deps, secrets: [] }, { ...row, state: 'sent' }, 'confirmed');
  const after = await w.store.getCoin(a.id);
  assert.deepEqual([after.fees_total, after.burn_sent, after.app_share], [coin.fees_total, coin.burn_sent, coin.app_share]);
  assert.equal((await w.store.fees(a.id, 10)).length, 1);
});

test('a collect that fails on chain credits nothing and is retried next run; an expired one too', async () => {
  const w = await world();
  const a = await liveCoin(w, 'fails', { fees: SOL });
  w.chain.onSend = () => 'fail-on-chain';
  const s1 = await w.crank();
  assert.equal(s1.collect_settled.lost, 1);
  assert.equal((await w.store.getCoin(a.id)).fees_total, '0');
  w.chain.onSend = (info) => (info.keys.includes(a.vault) ? 'drop' : undefined);
  await w.crank();
  w.clock.tick(400 * 250); // its blockhash is long gone
  w.chain.held.clear();
  w.chain.onSend = null;
  const s3 = await w.crank();
  assert.equal(s3.reconciled.lost, 1);
  assert.equal((await w.store.getCoin(a.id)).fees_total, String(SOL), 'the retry collected');
});

test('lease: two runs never overlap; a claim payout waits for the crank', async () => {
  const w = await world();
  await liveCoin(w, 'leased', { fees: SOL });
  assert.ok(await w.store.acquireLease('someone-else', Math.floor(w.clock.now() / 1000), 90));
  const s = await w.crank();
  assert.deepEqual(s, { ok: true, did: 'nothing', busy: true, note: 'another run holds the lease' });
  assert.equal(w.chain.sent.length, 0);
  const coin = await w.store.getCoin(appId('leased'));
  const r = await payNow(w.deps, coin);
  assert.equal(r.sig, null);
  assert.match(r.note, /crank is running/);
  w.clock.tick(91_000);
  assert.equal((await w.crank()).ok, true, 'the lease expires by itself');
});

test('the ops wallet without SOL: nothing is sent and the summary says why', async () => {
  const w = await world();
  w.chain.sol.set(OPS, 0n);
  await liveCoin(w, 'no gas', { fees: SOL });
  const s = await w.crank();
  assert.equal(w.chain.sent.length, 0);
  assert.ok(s.notes.some((n) => n.includes('ops wallet') && n.includes(OPS)));
});

test('a coin whose creator is not the vault is never touched', async () => {
  const w = await world();
  const a = await liveCoin(w, 'not ours', { fees: SOL });
  w.pump.creators.set(a.mint, wallet('stranger'));
  const s = await w.crank();
  assert.equal(s.collect[0].note, "the app vault is not this coin's creator");
  assert.equal(w.chain.sent.length, 0);
});

test('burn wallet: waits without SHIPPED_MINT; with it, from 0.05 SOL buys $SHIPPED and burns every token', async () => {
  const w0 = await world();
  w0.chain.fund(BURN, SOL);
  assert.match((await w0.crank()).burn.note, /SHIPPED_MINT is not set/);
  assert.equal(w0.chain.balance(BURN), SOL);

  const shipped = mintOf('shipped');
  const w = await world({ shippedMint: shipped });
  w.chain.addMint(shipped, TOKEN_2022_PROGRAM);
  w.chain.fund(BURN, 40_000_000n);
  assert.match((await w.crank()).burn.note, /under 0.05 SOL/);
  w.chain.fund(BURN, 20_000_000n);
  const s = await w.crank();
  assert.equal(s.burn.sigs.length, 2, JSON.stringify(s.burn));
  const spent = 60_000_000n - 5_000_000n;
  assert.equal(s.burn.swapped, String(spent));
  assert.equal(s.burn.burned, String(spent * 1000n));
  assert.equal(w.chain.token(shipped, BURN), 0n, 'every bought token is burned');
  const burns = await w.store.raw(`SELECT kind, lamports::text AS lamports, tokens::text AS tokens FROM shipped_burns ORDER BY id`);
  assert.deepEqual(burns, [
    { kind: 'swap', lamports: String(spent + TX_FEE), tokens: String(spent * 1000n) }, // SOL spent, network fee included
    { kind: 'burn', lamports: '0', tokens: String(spent * 1000n) },
  ]);
  assert.equal((await w.store.totals()).burned, String(spent * 1000n));
});

test('pending launches: mint on chain -> live; expired and no mint -> dropped; otherwise waiting', async () => {
  const w = await world();
  const mk = async (label, lastValid) => {
    const id = appId(label);
    await w.store.reserveLaunch({ appId: id, mint: mintOf(label), ticker: 'AB', name: label, image: null, uri: null, vault: keys.vault(id).publicKey.toBase58(), launcher: wallet('l'), devBuy: 0n, lastValid, height: 0, now: 1 });
    return id;
  };
  const landed = await mk('landed', w.chain.height() + 100);
  const expired = await mk('expired', w.chain.height() - 100);
  const waiting = await mk('waiting', w.chain.height() + 100);
  w.chain.addMint(mintOf('landed'));
  const r = await settlePending({ ...w.deps, secrets: [] });
  assert.deepEqual(r, { live: [mintOf('landed')], dropped: [mintOf('expired')], waiting: 1 });
  assert.equal((await w.store.getCoin(landed)).status, 'live');
  assert.equal(await w.store.getCoin(expired), null);
  assert.equal((await w.store.getCoin(waiting)).status, 'pending');
});
