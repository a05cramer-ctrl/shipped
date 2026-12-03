// POST /api/crank (Authorization: Bearer CRON_SECRET) : the run that collects, splits, pays and burns.

import { makeChain } from '../chain.js';
import { loadConfig } from '../config.js';
import { runCrank } from '../crank.js';
import { allow, authorized, dbFailure, noDb, noSeed, send } from '../http.js';
import { makeJupiter } from '../jupiter.js';
import { makeKeys } from '../keys.js';
import { neonStore } from '../neon.js';
import { makePump } from '../pump.cjs';
import { realClock } from '../util.js';

export function create({
  cfg = loadConfig,
  store = (c) => neonStore(c.databaseUrl),
  keys = (c) => makeKeys(c.seed),
  chain = (c) => makeChain({ rpcUrl: c.rpcUrl }),
  jup = (c) => makeJupiter({ base: c.jupBase }),
  pump = (rpc) => makePump({ connection: () => rpc.connection() }),
  clock = realClock,
} = {}) {
  return async function crank(req, res) {
    if (!allow(req, res, ['POST'])) return;
    let c;
    try {
      c = cfg();
    } catch {
      return send(res, 500, { ok: false, error: 'configuration could not be read' });
    }
    if (!authorized(req, c.cronSecret)) return send(res, 401, { ok: false, error: 'unauthorized' });
    try {
      const k = keys(c);
      if (!k) return noSeed(res);
      const db = store(c);
      if (!db) return noDb(res);
      const rpc = chain(c);
      let summary;
      try {
        summary = await runCrank({ cfg: c, keys: k, store: db, chain: rpc, jup: jup(c), pump: pump(rpc), clock });
      } catch (err) {
        return dbFailure(res, err);
      }
      return send(res, summary.ok ? 200 : 500, summary);
    } catch {
      return send(res, 500, { ok: false, error: 'the crank could not start' });
    }
  };
}

export default create();
