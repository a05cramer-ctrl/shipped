// Everything that moves SOL or tokens, shared by the crank and the claim endpoint.
//   split            90% app / 10% burn of a collected amount (pure)
//   planDistribute   what one vault can send right now to the burn wallet and the app (pure)
//   sendTx           store the signature first, then send (the pattern of every move)
//   settleTx         the verdict of one transaction + what it means, applied once
//   distribute       one vault -> burn wallet + payout wallet transaction
// `ctx` = { cfg, keys, store, chain, clock, secrets, run }.

import {
  APP_BPS,
  BURN_BPS,
  BURN_SEND_MIN_LAMPORTS,
  VAULT_RENT_LAMPORTS,
} from './constants.js';
import { waitDetails } from './settle.js';
import { buildTransfersTx } from './tx.js';
import { big, brief, nowSec, wasRefused } from './util.js';

/** collected -> { app, burn } with app + burn === collected; the burn side is rounded down. */
export function split(collected) {
  const c = BigInt(collected);
  if (c <= 0n) return { app: 0n, burn: 0n };
  const burn = (c * BURN_BPS) / (APP_BPS + BURN_BPS);
  return { app: c - burn, burn };
}

/**
 * What a vault holding `balance` lamports can send now. The vault always keeps its rent.
 * The burn share goes first (from 0.001 SOL); the app's share only to a claimed wallet and
 * only from `minPayout`. Both are capped by what the ledger says is still owed.
 */
export function planDistribute(coin, balance, minPayout) {
  let avail = BigInt(balance) - VAULT_RENT_LAMPORTS;
  if (avail <= 0n) return { burn: 0n, payout: 0n };
  const burnOwed = big(coin.burn_share) - big(coin.burn_sent);
  let burn = burnOwed < avail ? burnOwed : avail;
  if (burn < BURN_SEND_MIN_LAMPORTS) burn = 0n;
  avail -= burn;
  let payout = 0n;
  if (coin.payout_wallet) {
    const owed = big(coin.app_share) - big(coin.app_paid);
    payout = owed < avail ? owed : avail;
    if (payout < BigInt(minPayout) || payout <= 0n) payout = 0n;
  }
  return { burn, payout };
}

/** Sends an already stored transaction. A refusal by the node is a failed transaction. */
export async function sendTx(ctx, row) {
  try {
    await ctx.chain.sendRaw(row.raw);
    return 'sent';
  } catch (err) {
    if (wasRefused(err)) {
      await ctx.store.setTxState(row.id, 'failed', nowSec(ctx.clock));
      return `refused: ${brief(err, ctx.secrets)}`;
    }
    return 'sent'; // no answer: the signature status decides later
  }
}

const parseMeta = (tx) => {
  try {
    return JSON.parse(tx.meta || '{}');
  } catch {
    return {};
  }
};

/**
 * Applies the verdict `outcome` (confirmed | failed | expired | pending) of one stored
 * transaction. Returns 'confirmed' | 'failed' | 'expired' | 'pending' (pending also when a
 * confirmed transaction cannot be read yet: the next look tries again).
 */
export async function settleTx(ctx, tx, outcome) {
  const { store, chain, clock } = ctx;
  const now = nowSec(clock);
  if (outcome === 'pending') return 'pending';
  if (outcome !== 'confirmed') {
    await store.setTxState(tx.id, outcome, now);
    return outcome;
  }
  const meta = parseMeta(tx);
  if (tx.kind === 'collect') {
    const effect = await chain.txEffect(tx.sig, meta.vault);
    if (!effect) return 'pending';
    const collected = effect.sol > 0n ? effect.sol : 0n;
    const { app, burn } = split(collected);
    await store.collectConfirmed({ txId: tx.id, collected, app, burn, now });
    return 'confirmed';
  }
  if (tx.kind === 'distribute') {
    await store.distributeConfirmed({ txId: tx.id, now });
    return 'confirmed';
  }
  if (tx.kind === 'swap') {
    const effect = await chain.txEffect(tx.sig, meta.wallet, meta.mint);
    if (!effect) return 'pending';
    await store.burnConfirmed({ txId: tx.id, lamports: effect.sol < 0n ? -effect.sol : 0n, tokens: effect.token > 0n ? effect.token : 0n, now });
    return 'confirmed';
  }
  if (tx.kind === 'burn') {
    await store.burnConfirmed({ txId: tx.id, tokens: BigInt(meta.tokens || '0'), now });
    return 'confirmed';
  }
  await store.setTxState(tx.id, 'confirmed', now); // sweep
  return 'confirmed';
}

/** Waits (bounded) for `rows` and settles each. -> [verdict] */
export async function waitAndSettle(ctx, rows, maxMs) {
  if (!rows.length) return [];
  const details = await waitDetails(ctx, rows, Math.max(0, maxMs));
  const out = [];
  for (let i = 0; i < rows.length; i += 1) out.push(await settleTx(ctx, rows[i], details[i].outcome));
  return out;
}

/**
 * One distribute out of the coin's vault (fee paid by the ops wallet). -> { row, burn, payout,
 * note } with row = the stored transaction (sent), or null when nothing was sent.
 */
export async function distribute(ctx, coin, { minPayout, reason = 'forward' }) {
  const { keys, store, chain, clock } = ctx;
  const vault = keys.vault(coin.app_id);
  const balance = await chain.getBalance(vault.publicKey.toBase58());
  const plan = planDistribute(coin, balance, minPayout);
  if (plan.burn === 0n && plan.payout === 0n) return { row: null, ...plan, note: 'nothing to send yet' };
  const parts = [];
  if (plan.burn > 0n) parts.push({ to: keys.burn().publicKey.toBase58(), lamports: plan.burn });
  if (plan.payout > 0n) parts.push({ to: coin.payout_wallet, lamports: plan.payout });
  const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();
  const built = buildTransfersTx({ payer: keys.ops(), from: vault, parts, blockhash });
  if (!built) return { row: null, ...plan, note: 'distribute could not be built' };
  const row = await store.beginDistribute({
    appId: coin.app_id, run: ctx.run || null, sig: built.sig, raw: built.raw, lastValid: lastValidBlockHeight,
    burn: plan.burn, payout: plan.payout, wallet: coin.payout_wallet || null, reason, now: nowSec(clock),
  });
  if (!row) return { row: null, ...plan, note: 'another transaction of this vault is in the air' };
  const sent = await sendTx(ctx, row);
  if (sent !== 'sent') return { row: null, ...plan, note: sent };
  return { row, ...plan, note: null };
}
