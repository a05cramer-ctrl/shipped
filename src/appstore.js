// The App Store, without an API key: Apple's public iTunes Search API.
//   - parseAppId: any App Store link (apps.apple.com/{cc}/app/{slug}/id{digits}, with or without
//     the slug, a query or the scheme; itunes.apple.com/...id{digits}) or a bare 6-12 digit id
//     -> the id as a string, else null.
//   - lookup(id): GET itunes.apple.com/lookup?id=&entity=software&country=us, then country=gb
//     when the US store has no result. Every doubt fails CLOSED:
//     AppStoreError('not_found') when neither store knows the app,
//     AppStoreError('appstore_unreachable') for network errors, timeouts, non-200 and junk.
//   - search(term): GET itunes.apple.com/search?term=&entity=software&limit=12&country=us.
// Apple caches lookup answers for a few hours: a fresh description edit can take that long to show.

const ID = /^\d{6,12}$/;
export const isAppId = (v) => typeof v === 'string' && ID.test(v);

const LOOKUP_URL = 'https://itunes.apple.com/lookup';
const SEARCH_URL = 'https://itunes.apple.com/search';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const ICON_HOSTS = /^https:\/\/([a-z0-9-]+\.)*mzstatic\.com\//i;
export const SEARCH_LIMIT = 12;
export const TIMEOUT_MS = 6_000;

export class AppStoreError extends Error {
  constructor(reason, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
  }
}

/** Only Apple's image CDN (*.mzstatic.com, https) may be fetched for a coin image. */
export const isAppIcon = (url) => typeof url === 'string' && ICON_HOSTS.test(url);

export function parseAppId(input) {
  if (typeof input === 'number' && Number.isSafeInteger(input)) input = String(input);
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text || text.length > 400) return null;
  if (isAppId(text)) return text;
  if (/^id\d{6,12}$/i.test(text)) return text.slice(2);
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (!/^(apps|itunes)\.apple\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  // the id is the last path segment "id<digits>": /{cc}/app/{slug}/id123, /app/id123, /us/app/id123
  const last = parts[parts.length - 1] || '';
  const m = /^id(\d{6,12})$/i.exec(last);
  if (m && parts.some((p) => p.toLowerCase() === 'app')) return m[1];
  // itunes.apple.com/lookup?id=123 style
  const q = u.searchParams.get('id');
  if (q && isAppId(q) && /^itunes\.apple\.com$/i.test(u.hostname)) return q;
  return null;
}

export const appStoreUrl = (id) => `https://apps.apple.com/app/id${id}`;

const str = (v) => (typeof v === 'string' ? v : '');
const oneLine = (v) => str(v).replace(/\s+/g, ' ').trim();
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The bigger icon: artworkUrl512, else artworkUrl100; only from mzstatic.com. */
function iconOf(r) {
  for (const u of [r.artworkUrl512, r.artworkUrl100, r.artworkUrl60]) if (isAppIcon(u)) return u;
  return null;
}

/** One iTunes software result -> the app shape. `full` keeps the long texts (lookup). */
export function mapResult(r, { full = true } = {}) {
  if (!r || typeof r !== 'object') return null;
  const id = r.trackId !== undefined && r.trackId !== null ? String(r.trackId) : '';
  if (!isAppId(id)) return null;
  const name = oneLine(r.trackName);
  if (!name) return null;
  const sellerUrl = /^https?:\/\//i.test(str(r.sellerUrl)) ? str(r.sellerUrl).trim() : null;
  const app = {
    id,
    name,
    icon: iconOf(r),
    developer: oneLine(r.artistName) || oneLine(r.sellerName) || null,
    developerId: r.artistId !== undefined && r.artistId !== null && /^\d{1,15}$/.test(String(r.artistId)) ? String(r.artistId) : null,
    sellerUrl,
    genre: oneLine(r.primaryGenreName) || null,
    rating: num(r.averageUserRating),
    ratings: num(r.userRatingCount),
    price: oneLine(r.formattedPrice) || null,
    bundleId: oneLine(r.bundleId) || null,
    version: oneLine(r.version) || null,
    url: str(r.trackViewUrl).startsWith('https://apps.apple.com/') ? str(r.trackViewUrl) : appStoreUrl(id),
    released: oneLine(r.releaseDate) || null,
  };
  if (full) {
    app.description = str(r.description);
    app.releaseNotes = str(r.releaseNotes);
  }
  return app;
}

const isSoftware = (r) => r && (r.kind === 'software' || r.wrapperType === 'software' || r.kind === 'mac-software');

/** Reads a lookup answer for `id`. null = not in this store. Throws on a malformed answer. */
export function parseLookup(json, id) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.results)) throw new AppStoreError('appstore_unreachable', 'not a lookup answer');
  const hit = json.results.find((r) => isSoftware(r) && String(r.trackId) === id);
  if (!hit) return null;
  const app = mapResult(hit);
  if (!app) throw new AppStoreError('appstore_unreachable', 'unreadable result');
  return app;
}

export function parseSearch(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.results)) throw new AppStoreError('appstore_unreachable', 'not a search answer');
  const seen = new Set();
  const out = [];
  for (const r of json.results) {
    if (!isSoftware(r)) continue;
    const app = mapResult(r, { full: false });
    if (!app || seen.has(app.id)) continue;
    seen.add(app.id);
    out.push(app);
    if (out.length >= SEARCH_LIMIT) break;
  }
  return out;
}

export function makeAppStore({ fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  async function getJson(url) {
    let res;
    try {
      res = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new AppStoreError('appstore_unreachable', 'network');
    }
    if (!res || !res.ok) throw new AppStoreError('appstore_unreachable', `status ${res ? res.status : '?'}`);
    try {
      // Apple answers text/javascript; read text and parse it ourselves
      return JSON.parse(await res.text());
    } catch {
      throw new AppStoreError('appstore_unreachable', 'not json');
    }
  }

  return {
    /** -> the app (with description + releaseNotes). Throws AppStoreError. */
    async lookup(id) {
      if (!isAppId(id)) throw new AppStoreError('not_found', 'bad id');
      for (const country of ['us', 'gb']) {
        const json = await getJson(`${LOOKUP_URL}?id=${id}&entity=software&country=${country}`);
        const app = parseLookup(json, id);
        if (app) return app;
      }
      throw new AppStoreError('not_found');
    },

    /** -> up to 12 apps (no long texts). Throws AppStoreError('appstore_unreachable'). */
    async search(term) {
      const t = String(term || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (!t) return [];
      const json = await getJson(`${SEARCH_URL}?term=${encodeURIComponent(t)}&entity=software&limit=${SEARCH_LIMIT}&country=us`);
      return parseSearch(json);
    },
  };
}
