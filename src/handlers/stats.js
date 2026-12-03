// GET /api/stats : {coins, fees_total_sol, paid_to_apps_sol, burned_shipped, claimed_apps}.

import { loadConfig } from '../config.js';
import { allow, dbFailure, noDb, send } from '../http.js';
import { neonStore } from '../neon.js';
import { solNumber } from '../util.js';
import { uiTokens } from '../view.js';

export function create({ cfg = loadConfig, store = (c) => neonStore(c.databaseUrl) } = {}) {
  return async function stats(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const db = store(c);
      if (!db) return noDb(res);
      let t;
      try {
        t = await db.totals();
      } catch (err) {
        return dbFailure(res, err);
      }
      const last = Number(t.last_crank);
      return send(
        res,
        200,
        {
          ok: true,
          coins: Number(t.coins || 0),
          fees_total_sol: solNumber(t.fees_total),
          paid_to_apps_sol: solNumber(t.paid),
          burned_shipped: uiTokens(t.burned),
          claimed_apps: Number(t.claimed || 0),
          shipped_mint: c.shippedMint,
          last_crank: Number.isFinite(last) && last > 0 ? last : null,
        },
        'public, s-maxage=20, stale-while-revalidate=40',
      );
    } catch {
      return send(res, 500, { ok: false, error: 'stats are not available right now' });
    }
  };
}

export default create();
