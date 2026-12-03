// The crank: one bounded, repeatable run every 30 minutes (:21 and :51).
//   lease -> settle what earlier runs left "sent" -> pending launches: live or dropped ->
//   collect creator fees into each app vault (90% app / 10% burn, credited on landing) ->
//   distribute: the 10% to the burn wallet, a claimed app's 90% to their wallet ->
//   burn wallet: SOL -> $SHIPPED (Jupiter) -> SPL burn
// Safe to run again at any time: every step starts from what the database and the chain say.

import {
  BURN_SEND_MIN_LAMPORTS,
  BURN_SWAP_MIN_LAMPORTS,
  BURN_WALLET_RESERVE_LAMPORTS,
  CRANK_BUDGET_MS,
  LEASE_SECONDS,
  MIN_COLLECT_LAMPORTS,
  MIN_TIME_FOR_COIN_MS,
  OPS_MIN_LAMPORTS,
  PAYOUT_MIN_LAMPORTS,
  SOL_MINT,
  TX_WAIT_MS,
} from './constants.js';
import { distribute, sendTx, settleTx, waitAndSettle } from './moves.js';
import { txDetails } from './settle.js';
import { ataAddress, buildBurnTx, buildInstructionTx, signSwapTx } from './tx.js';
import { brief, nowSec } from './util.js';
import { secretsOf } from './config.js';

const count = (verdicts) => {
  const out = { confirmed: 0, pending: 0, lost: 0 };
  for (const v of verdicts) {
    if (v === 'confirmed') out.confirmed += 1;
    else if (v === 'pending') out.pending += 1;
    else out.lost += 1;
  }
  return out;
};

/** Step 1: every transaction an earlier run left "sent" gets its verdict from the chain. */
async function reconcile(ctx) {
  const sent = await ctx.store.sentTxs();
  if (!sent.length) return { checked: 0, confirmed: 0, pending: 0, lost: 0 };
  const details = await txDetails(ctx.chain, sent);
  const verdicts = [];
  for (let i = 0; i < sent.length; i += 1) verdicts.push(await settleTx(ctx, sent[i], details[i].outcome));
  return { checked: sent.length, ...count(verdicts) };
}

/** Step 2: pending launches. Mint on chain -> live; blockhash long expired and no mint -> dropped. */
export async function settlePending(ctx) {
  const { store, chain, clock } = ctx;
  const pending = await store.pendingCoins();
  const out = { live: [], dropped: [], waiting: 0 };
  if (!pending.length) return out;
  const accounts = await chain.getAccounts(pending.map((c) => c.mint));
  let height = null;
  for (let i = 0; i < pending.length; i += 1) {
    const c = pending[i];
    if (accounts[i]) {
      if (await store.markLive({ mint: c.mint, now: nowSec(clock) })) out.live.push(c.mint);
      continue;
    }
    if (height === null) height = Number(await chain.blockHeight('finalized'));
    if (height > Number(c.last_valid) && (await store.dropPending({ mint: c.mint, height }))) out.dropped.push(c.mint);
    else out.waiting += 1;
  }
  return out;
}

/** Step 3, one coin: collect its creator fees into its vault when 0.01 SOL is waiting. */
async function collectCoin(ctx, coin) {
  const { keys, store, chain, pump, clock } = ctx;
  const vault = keys.vault(coin.app_id);
  const address = vault.publicKey.toBase58();
  const state = await pump.state(coin.mint);
  if (!state.curve && !state.pool) return { note: 'no bonding curve or pool found' };
  if (state.curve && !state.curve.solQuote) return { note: 'coin is not quoted in SOL' };
  const ofCurve = !!state.curve && state.curve.creator === address;
  const ofPool = !!state.pool && state.pool.coinCreator === address;
  if (!ofCurve && !ofPool) return { note: "the app vault is not this coin's creator" };
  const waiting = (await pump.creatorWaiting(address)) + (ofCurve ? state.curve.creatorFee : 0n) + (ofPool ? state.pool.creatorFees : 0n);
  if (waiting < MIN_COLLECT_LAMPORTS) return { waiting: waiting.toString(), note: 'under 0.01 SOL waiting' };
  const groups = await pump.collectInstructions({ mint: coin.mint, vault: address, ops: keys.ops().publicKey.toBase58(), state });
  const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();
  let kind = 'collect';
  let built = buildInstructionTx({ payer: keys.ops(), signers: [vault], instructions: groups.flat(), blockhash, units: 400_000 });
  if (!built && groups.length > 1) {
    kind = 'sweep'; // too big for one packet: the sweeps go first, the collect on the next pass
    built = buildInstructionTx({ payer: keys.ops(), signers: [vault], instructions: groups[0], blockhash, units: 200_000 });
  }
  if (!built) return { waiting: waiting.toString(), note: 'collect does not fit in one transaction' };
  const row = await store.beginTx({ kind, appId: coin.app_id, run: ctx.run, sig: built.sig, raw: built.raw, lastValid: lastValidBlockHeight, meta: { vault: address, mint: coin.mint }, now: nowSec(clock) });
  if (!row) return { waiting: waiting.toString(), note: 'another transaction of this vault is in the air' };
  const sent = await sendTx(ctx, row);
  return { waiting: waiting.toString(), kind, sig: built.sig, row: sent === 'sent' ? row : null, note: sent === 'sent' ? null : sent };
}

/** Step 5: the burn wallet. Tokens -> SPL burn; else >= 0.05 SOL -> buy $SHIPPED. */
async function burnStep(ctx) {
  const { cfg, keys, store, chain, jup, clock } = ctx;
  if (!cfg.shippedMint) return { note: 'SHIPPED_MINT is not set: the burn wallet keeps its SOL until it is' };
  const wallet = keys.burn();
  const address = wallet.publicKey.toBase58();
  const info = await chain.mintInfo(cfg.shippedMint);
  if (!info) return { note: 'SHIPPED_MINT is not a mint on chain' };
  const ata = ataAddress(cfg.shippedMint, address, info.program);
  const out = { wallet: address, sigs: [], burned: '0', swapped: '0' };
  for (let round = 0; round < 2 && ctx.left() > MIN_TIME_FOR_COIN_MS; round += 1) {
    const tokens = await chain.tokenBalance(ata);
    const balance = await chain.getBalance(address);
    let row = null;
    const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();
    if (tokens > 0n) {
      const built = buildBurnTx({ payer: wallet, mint: cfg.shippedMint, program: info.program, amount: tokens, blockhash });
      if (!built) return { ...out, note: 'burn could not be built' };
      row = await store.beginTx({ kind: 'burn', sig: built.sig, raw: built.raw, lastValid: lastValidBlockHeight, meta: { tokens: tokens.toString(), mint: cfg.shippedMint, wallet: address }, now: nowSec(clock) });
    } else if (balance >= BURN_SWAP_MIN_LAMPORTS) {
      const amount = balance - BURN_WALLET_RESERVE_LAMPORTS;
      const quote = await jup.quote({ inputMint: SOL_MINT, outputMint: cfg.shippedMint, amount });
      if (!quote) return { ...out, note: 'no Jupiter route to $SHIPPED yet' };
      const swap = await jup.swapTransaction({ quote, user: address });
      const signed = signSwapTx(swap.swapTransaction, wallet);
      row = await store.beginTx({ kind: 'swap', sig: signed.sig, raw: signed.raw, lastValid: swap.lastValidBlockHeight || lastValidBlockHeight, lamports: amount, meta: { mint: cfg.shippedMint, wallet: address }, now: nowSec(clock) });
    } else {
      return { ...out, note: out.sigs.length ? null : 'under 0.05 SOL in the burn wallet' };
    }
    if (!row) return { ...out, note: 'a burn-wallet transaction is still in the air' };
    if ((await sendTx(ctx, row)) !== 'sent') return { ...out, note: 'burn-wallet transaction was refused' };
    out.sigs.push(row.sig);
    const [verdict] = await waitAndSettle(ctx, [row], Math.min(TX_WAIT_MS, ctx.left() - 3_000));
    if (verdict !== 'confirmed') return { ...out, note: `${row.kind} is ${verdict}` };
    if (row.kind === 'burn') out.burned = (BigInt(out.burned) + BigInt(JSON.parse(row.meta).tokens)).toString();
    else out.swapped = (BigInt(out.swapped) + BigInt(row.lamports)).toString();
  }
  return out;
}

/** deps: { cfg, keys, store, chain, pump, jup, clock, runId? }. Returns the JSON summary. */
export async function runCrank(deps) {
  const { cfg, keys, store, chain, clock } = deps;
  const started = clock.now();
  const run = deps.runId || `${started.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const secrets = secretsOf(cfg);
  const ctx = { ...deps, run, secrets, left: () => started + (cfg.budgetMs || CRANK_BUDGET_MS) - clock.now() };
  const summary = {
    ok: true, run, at: Math.floor(started / 1000), ops: null, burn_wallet: null,
    reconciled: null, launches: null, collect: [], distribute: [], burn: null, signatures: [], notes: [],
  };
  const step = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      summary.notes.push(`${name}: ${brief(err, secrets)}`);
      return undefined;
    }
  };

  await store.ensureSchema();
  if (!(await store.acquireLease(run, nowSec(clock), LEASE_SECONDS))) {
    return { ok: true, did: 'nothing', busy: true, note: 'another run holds the lease' };
  }
  try {
    const ops = keys.ops().publicKey.toBase58();
    summary.ops = ops;
    summary.burn_wallet = keys.burn().publicKey.toBase58();

    summary.reconciled = await step('reconcile', () => reconcile(ctx));
    summary.launches = await step('launches', () => settlePending(ctx));

    const opsBalance = await step('ops balance', () => chain.getBalance(ops));
    const canPay = opsBalance !== undefined && opsBalance >= OPS_MIN_LAMPORTS;
    if (!canPay) summary.notes.push(`the ops wallet ${ops} needs at least ${Number(OPS_MIN_LAMPORTS) / 1e9} SOL to pay for collects and payouts`);

    if (canPay) {
      // collect
      const coins = (await step('coins', () => store.crankCoins())) || [];
      const inAir = [];
      for (const coin of coins) {
        if (ctx.left() < MIN_TIME_FOR_COIN_MS + TX_WAIT_MS) break;
        await store.touchCoin(coin.app_id, nowSec(clock));
        const r = await step(`collect ${coin.ticker}`, () => collectCoin(ctx, coin));
        if (!r) continue;
        if (r.row) inAir.push(r.row);
        if (r.sig) summary.signatures.push(r.sig);
        if (r.sig || r.note !== 'under 0.01 SOL waiting') summary.collect.push({ app: coin.app_id, ticker: coin.ticker, waiting: r.waiting || null, kind: r.kind || null, sig: r.sig || null, note: r.note || null });
      }
      const v1 = (await step('collect wait', () => waitAndSettle(ctx, inAir, Math.min(TX_WAIT_MS, ctx.left() - 8_000)))) || [];
      if (inAir.length) summary.collect_settled = count(v1);

      // distribute
      const owing = (await step('owing', () => store.owingCoins({ burnMin: BURN_SEND_MIN_LAMPORTS, payoutMin: PAYOUT_MIN_LAMPORTS }))) || [];
      const inAir2 = [];
      for (const coin of owing) {
        if (ctx.left() < MIN_TIME_FOR_COIN_MS) break;
        const r = await step(`distribute ${coin.ticker}`, () => distribute(ctx, coin, { minPayout: PAYOUT_MIN_LAMPORTS }));
        if (!r) continue;
        if (r.row) {
          inAir2.push(r.row);
          summary.signatures.push(r.row.sig);
        }
        summary.distribute.push({ app: coin.app_id, ticker: coin.ticker, burn_lamports: r.burn.toString(), payout_lamports: r.payout.toString(), sig: r.row ? r.row.sig : null, note: r.note });
      }
      const v2 = (await step('distribute wait', () => waitAndSettle(ctx, inAir2, Math.min(TX_WAIT_MS, ctx.left() - 6_000)))) || [];
      if (inAir2.length) summary.distribute_settled = count(v2);
    }

    summary.burn = (await step('burn', () => burnStep(ctx))) || null;
    if (summary.burn && summary.burn.sigs) summary.signatures.push(...summary.burn.sigs);

    summary.signatures = [...new Set(summary.signatures)];
    await store.setMeta('last_crank', String(nowSec(clock)));
  } catch (err) {
    summary.ok = false;
    summary.error = brief(err, secrets);
  } finally {
    try {
      await store.releaseLease(run);
    } catch {
      /* the lease expires by itself */
    }
  }
  if (!summary.notes.length) delete summary.notes;
  summary.took_ms = clock.now() - started;
  return summary;
}
