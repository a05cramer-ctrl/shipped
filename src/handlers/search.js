// GET /api/search?q=<words | App Store link | id> : up to 12 App Store apps, each with its coin
// if it has one. A link or an id is looked up directly (one result). Moves nothing.

import { loadConfig } from '../config.js';
import { allow, query, send } from '../http.js';
import { neonStore } from '../neon.js';
import { makeAppStore, parseAppId } from '../appstore.js';
import { realClock } from '../util.js';
import { appView, cachedApp, coinRef } from './app.js';

let shared = null;
const sharedAppStore = () => shared || (shared = makeAppStore());

export function create({ cfg = loadConfig, store = (c) => neonStore(c.databaseUrl), appstore = sharedAppStore, clock = realClock } = {}) {
  return async function search(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const q = String(query(req, 'q') || '').replace(/\s+/g, ' ').trim();
      if (!q || q.length > 100) return send(res, 400, { ok: false, error: 'bad_query', message: 'Search with 1 to 100 characters, or paste an App Store link.' });
      const db = store(c);
      const as = appstore(c);
      let apps;
      try {
        const id = parseAppId(q);
        if (id) {
          try {
            apps = [await cachedApp({ store: db, appstore: as, clock }, id)];
          } catch (err) {
            if (err && err.reason === 'not_found') apps = [];
            else throw err;
          }
        } else {
          apps = await as.search(q);
        }
      } catch {
        return send(res, 502, { ok: false, error: 'appstore_unreachable', message: 'The App Store could not be reached. Try again in a minute.' });
      }
      // coins unknown (no database, or it failed): has_coin is null, never a guessed false
      let coins = null;
      if (db) {
        try {
          coins = new Map((await db.coinsByApps(apps.map((a) => a.id))).map((r) => [r.app_id, r]));
        } catch {
          coins = null;
        }
      }
      const results = apps.map((a) => {
        const row = coins ? coins.get(a.id) : undefined;
        return { ...appView(a), has_coin: coins ? !!row : null, coin: coinRef(row) };
      });
      return send(res, 200, { ok: true, q, apps: results }, 'public, s-maxage=60, stale-while-revalidate=300');
    } catch {
      return send(res, 500, { ok: false, error: 'search is not available right now' });
    }
  };
}

export default create();
