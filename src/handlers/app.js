// GET /api/app?url=<App Store link or id> : the app (App Store lookup, cached 6 hours; a stale
// copy when Apple cannot be reached), the default ticker and the app's coin if it has one.
// Moves nothing.

import { loadConfig } from '../config.js';
import { PROFILE_CACHE_SECONDS } from '../constants.js';
import { allow, query, send } from '../http.js';
import { neonStore } from '../neon.js';
import { makeAppStore, parseAppId } from '../appstore.js';
import { defaultTicker } from '../launch.js';
import { nowSec, realClock } from '../util.js';

let shared = null;
const sharedAppStore = () => shared || (shared = makeAppStore());

/**
 * The app from the cache when it is younger than 6 hours, else fresh. Apple unreachable: the stale
 * cache, else the AppStoreError. Apple says not found: not found (a stale copy is not served).
 */
export async function cachedApp({ store, appstore, clock }, id) {
  let cached = null;
  if (store) {
    try {
      cached = await store.getProfile(id);
    } catch {
      cached = null;
    }
  }
  const now = nowSec(clock);
  if (cached && cached.data && now - cached.fetchedAt < PROFILE_CACHE_SECONDS) return cached.data;
  try {
    const app = await appstore.lookup(id);
    if (store) await store.putProfile(id, app, now).catch(() => {});
    return app;
  } catch (err) {
    if (err && err.reason === 'not_found') throw err;
    if (cached && cached.data) return cached.data;
    throw err;
  }
}

/** The app as the API shows it (lookup shape + suggested ticker). */
export const appView = (a) => ({
  id: a.id,
  name: a.name,
  icon: a.icon,
  developer: a.developer,
  developerId: a.developerId,
  sellerUrl: a.sellerUrl,
  genre: a.genre,
  rating: a.rating,
  ratings: a.ratings,
  price: a.price,
  bundleId: a.bundleId,
  version: a.version,
  url: a.url,
  released: a.released,
  ticker: defaultTicker(a.name),
});

export const coinRef = (row) => (row ? { mint: row.mint, ticker: row.ticker, status: row.status, claimed: !!row.payout_wallet } : null);

export function create({ cfg = loadConfig, store = (c) => neonStore(c.databaseUrl), appstore = sharedAppStore, clock = realClock } = {}) {
  return async function app(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const id = parseAppId(query(req, 'url') || query(req, 'id'));
      if (!id) return send(res, 400, { ok: false, error: 'bad_url', message: 'Paste an apps.apple.com/… app link.' });
      const db = store(c);
      let a;
      try {
        a = await cachedApp({ store: db, appstore: appstore(c), clock }, id);
      } catch (err) {
        if (err && err.reason === 'not_found') return send(res, 404, { ok: false, error: 'app_not_found', message: 'The App Store does not know that app.' });
        return send(res, 502, { ok: false, error: 'appstore_unreachable', message: 'The App Store could not be reached. Try again in a minute.' });
      }
      const row = db ? await db.getCoin(id).catch(() => null) : null;
      return send(
        res,
        200,
        { ok: true, ...appView(a), description: a.description || '', releaseNotes: a.releaseNotes || '', coin: coinRef(row) },
        'public, s-maxage=60, stale-while-revalidate=120',
      );
    } catch {
      return send(res, 500, { ok: false, error: 'app is not available right now' });
    }
  };
}

export default create();
