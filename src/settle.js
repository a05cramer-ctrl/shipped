// What happened to a transaction we signed? The signature was stored before sending, so this is
// the only place that decides, and it only ever answers from the chain:
//   confirmed  the cluster confirmed it without an error
//   failed     the cluster confirmed it WITH an error (it can never run again)
//   expired    the cluster does not know it and the FINALIZED block height is past the last
//              height at which its blockhash was valid (it can never land)
//   pending    anything else, including "we could not ask": wait, never guess
// The finalized height is read BEFORE the statuses, so a transaction that lands in between is
// seen as landed, not as expired.

/** [{ outcome, slot }] for every transaction; slot is the slot a landed transaction is in. */
export async function txDetails(chain, txs) {
  if (!txs.length) return [];
  let height;
  let statuses;
  try {
    height = await chain.blockHeight('finalized');
    statuses = await chain.sigStatuses(txs.map((t) => t.sig));
  } catch {
    return txs.map(() => ({ outcome: 'pending', slot: null }));
  }
  return txs.map((t, i) => {
    const st = statuses[i];
    const slot = st && Number.isSafeInteger(st.slot) ? st.slot : null;
    if (st && st.confirmed) return { outcome: st.err ? 'failed' : 'confirmed', slot };
    if (st) return { outcome: 'pending', slot };
    return { outcome: Number(height) > Number(t.last_valid) ? 'expired' : 'pending', slot: null };
  });
}

/**
 * Polls until every transaction is resolved or `maxMs` has passed. While one is pending and its
 * blockhash may still be valid, the SAME signed bytes are sent again (same signature, so it can
 * only ever land once). Returns the details of the last look.
 */
export async function waitDetails({ chain, clock }, txs, maxMs) {
  const until = clock.now() + Math.max(0, maxMs);
  let details = await txDetails(chain, txs);
  let round = 0;
  while (details.some((d) => d.outcome === 'pending') && clock.now() + 1200 <= until) {
    await clock.sleep(1200);
    round += 1;
    if (round % 3 === 0) {
      for (let i = 0; i < txs.length; i += 1) {
        if (details[i].outcome === 'pending' && txs[i].raw) {
          try {
            await chain.sendRaw(txs[i].raw);
          } catch {
            /* the status decides, not the send */
          }
        }
      }
    }
    details = await txDetails(chain, txs);
  }
  return details;
}

export const waitTxs = async (ctx, txs, maxMs) => (await waitDetails(ctx, txs, maxMs)).map((d) => d.outcome);
