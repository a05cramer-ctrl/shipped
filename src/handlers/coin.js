// GET /api/coin?mint=<mint> | ?app=<id or link> : one coin with its fee ledger and payouts.

import { loadConfig } from '../config.js';
import { LEDGER_ROWS } from '../constants.js';
import { allow, dbFailure, noDb, query, send } from '../http.js';
import { makeJupiter } from '../jupiter.js';
import { neonStore } from '../neon.js';
import { parseAppId } from '../appstore.js';
import { coinDetail, feeView, payoutView } from '../view.js';

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function create({ cfg = loadConfig, store = (c) => neonStore(c.databaseUrl), jup = (c) => makeJupiter({ base: c.jupBase }) } = {}) {
  return async function coin(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const mint = query(req, 'mint');
      const appId = parseAppId(query(req, 'app'));
      if (!(mint && MINT.test(mint)) && !appId) return send(res, 400, { ok: false, error: 'bad_query', message: 'Use ?mint=<mint> or ?app=<id>.' });
      const db = store(c);
      if (!db) return noDb(res);
      let row;
      let fees;
      let payouts;
      try {
        row = mint && MINT.test(mint) ? await db.coinByMint(mint) : await db.getCoin(appId);
        if (!row) return send(res, 404, { ok: false, error: 'no_coin' });
        [fees, payouts] = await Promise.all([db.fees(row.app_id, LEDGER_ROWS), db.payouts(row.app_id, LEDGER_ROWS)]);
      } catch (err) {
        return dbFailure(res, err);
      }
      let cap;
      try {
        cap = (await jup(c).marketCaps([row.mint])).get(row.mint);
      } catch {
        cap = undefined;
      }
      return send(res, 200, { ok: true, coin: coinDetail(row, cap, row.vault), fees: fees.map(feeView), payouts: payouts.map(payoutView) }, 'public, s-maxage=20, stale-while-revalidate=40');
    } catch {
      return send(res, 500, { ok: false, error: 'coin is not available right now' });
    }
  };
}

export default create();
