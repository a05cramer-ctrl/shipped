// Shapes shared by the read endpoints. Times are unix seconds; SOL amounts are numbers.

import { SHIPPED_DECIMALS, VAULT_RENT_LAMPORTS } from './constants.js';
import { solscanTx } from './http.js';
import { big, solNumber } from './util.js';

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** One coin as the board shows it. cap = { mcap, price } from Jupiter, or undefined. */
export function coinView(row, cap) {
  return {
    app_id: row.app_id,
    app_name: row.name,
    developer: row.developer || null,
    app_image: row.image,
    ticker: row.ticker,
    mint: row.mint,
    status: row.status,
    mcap: cap && cap.mcap !== null ? cap.mcap : null,
    price_usd: cap && cap.price !== null ? cap.price : null,
    fees_total_sol: solNumber(row.fees_total),
    app_share_sol: solNumber(row.app_share),
    claimed: !!row.payout_wallet,
    created_at: num(row.created_at),
  };
}

/** The detail view: the board fields + vault, payout wallet and balances owed. */
export function coinDetail(row, cap, vault) {
  const owed = big(row.app_share) - big(row.app_paid);
  return {
    ...coinView(row, cap),
    vault,
    launcher: row.launcher,
    metadata_uri: row.uri,
    dev_buy_sol: solNumber(row.dev_buy),
    create_sig: row.create_sig,
    live_at: num(row.live_at),
    payout_wallet: row.payout_wallet || null,
    claimed_at: num(row.claimed_at),
    app_paid_sol: solNumber(row.app_paid),
    app_owed_sol: solNumber(owed > 0n ? owed : 0n),
    burn_share_sol: solNumber(row.burn_share),
    burn_sent_sol: solNumber(row.burn_sent),
    vault_rent_sol: solNumber(VAULT_RENT_LAMPORTS),
    pump_url: `https://pump.fun/coin/${row.mint}`,
  };
}

export const feeView = (f) => ({
  sig: f.sig,
  collected_sol: solNumber(f.collected),
  app_sol: solNumber(f.app_share),
  burn_sol: solNumber(f.burn_share),
  at: num(f.at),
  solscan: solscanTx(f.sig),
});

export const payoutView = (p) => ({ sig: p.sig, wallet: p.wallet, sol: solNumber(p.lamports), reason: p.reason, at: num(p.at), solscan: solscanTx(p.sig) });

export const uiTokens = (raw, decimals = SHIPPED_DECIMALS) => Number(big(raw)) / 10 ** decimals;
