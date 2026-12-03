// GET /api/board?sort=mcap|new|fees&limit=50 : live coins with app, ticker, mint, market cap
// (Jupiter, 60 s cache), fees and whether the app claimed. Moves nothing.

import { loadConfig } from '../config.js';
import { BOARD_DEFAULT, BOARD_MAX } from '../constants.js';
import { allow, dbFailure, noDb, query, send } from '../http.js';
import { makeJupiter } from '../jupiter.js';
import { neonStore } from '../neon.js';
import { coinView } from '../view.js';

export function parseLimit(text) {
  const n = /^\d{1,4}$/.test(text || '') ? Number(text) : BOARD_DEFAULT;
  return Math.max(1, Math.min(BOARD_MAX, n || BOARD_DEFAULT));
}

export function create({ cfg = loadConfig, store = (c) => neonStore(c.databaseUrl), jup = (c) => makeJupiter({ base: c.jupBase }) } = {}) {
  return async function board(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const db = store(c);
      if (!db) return noDb(res);
      const sortIn = query(req, 'sort');
      const sort = ['mcap', 'new', 'fees'].includes(sortIn) ? sortIn : 'mcap';
      const limit = parseLimit(query(req, 'limit'));
      let rows;
      try {
        rows = await db.board(sort === 'fees' ? 'fees' : 'new', sort === 'mcap' ? 500 : limit);
      } catch (err) {
        return dbFailure(res, err);
      }
      let caps = new Map();
      try {
        caps = await jup(c).marketCaps(rows.map((r) => r.mint));
      } catch {
        caps = new Map();
      }
      let coins = rows.map((r) => coinView(r, caps.get(r.mint)));
      if (sort === 'mcap') {
        coins = coins
          .map((x, i) => [x, i])
          .sort((a, b) => (b[0].mcap ?? -1) - (a[0].mcap ?? -1) || a[1] - b[1])
          .map((p) => p[0])
          .slice(0, limit);
      }
      return send(res, 200, { ok: true, sort, coins }, 'public, s-maxage=30, stale-while-revalidate=60');
    } catch {
      return send(res, 500, { ok: false, error: 'board is not available right now' });
    }
  };
}

export default create();
