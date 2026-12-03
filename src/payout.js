// Paying a freshly claimed app right away: under the crank's lease (so a crank and a claim
// never move the same vault at once), one distribute with the claim minimum, a short wait.
// When the lease is taken the next crank pays instead.

import { CLAIM_PAYOUT_MIN_LAMPORTS } from './constants.js';
import { distribute, waitAndSettle } from './moves.js';
import { brief, nowSec, solNumber } from './util.js';
import { secretsOf } from './config.js';

export async function payNow({ cfg, keys, store, chain, clock }, coin, reason = 'claim') {
  const holder = `claim-${clock.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (!(await store.acquireLease(holder, nowSec(clock), 40))) return { sig: null, sol: 0, note: 'the crank is running; it pays out within 30 minutes' };
  const ctx = { cfg, keys, store, chain, clock, secrets: secretsOf(cfg), run: holder };
  try {
    const r = await distribute(ctx, coin, { minPayout: CLAIM_PAYOUT_MIN_LAMPORTS, reason });
    if (!r.row) return { sig: null, sol: 0, note: r.payout === 0n ? 'nothing to pay yet: fees are paid out as they come in' : r.note };
    const [verdict] = await waitAndSettle(ctx, [r.row], 8_000);
    return { sig: r.row.sig, sol: r.payout > 0n ? solNumber(r.payout) : 0, status: verdict, note: null };
  } catch (err) {
    return { sig: null, sol: 0, note: `payout will be retried by the crank (${brief(err, ctx.secrets)})` };
  } finally {
    try {
      await store.releaseLease(holder);
    } catch {
      /* expires by itself */
    }
  }
}
