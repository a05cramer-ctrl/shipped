// Small helpers shared by the endpoint handlers (Vercel Node functions: (req, res)).

import { timingSafeEqual } from 'node:crypto';

export function send(res, status, body, cache = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(JSON.stringify(body));
}

/** Returns true when the method is allowed; otherwise answers (204 for OPTIONS, 405) and returns false. */
export function allow(req, res, methods) {
  const m = String(req.method || 'GET').toUpperCase();
  if (methods.includes(m)) return true;
  res.setHeader('Allow', methods.join(', '));
  if (m === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.end();
    return false;
  }
  send(res, 405, { ok: false, error: 'method_not_allowed', message: `Use ${methods.join(' or ')}.` });
  return false;
}

export function query(req, name) {
  if (req.query && typeof req.query === 'object' && req.query[name] !== undefined) {
    const v = req.query[name];
    return String(Array.isArray(v) ? v[0] : v);
  }
  try {
    const u = new URL(req.url || '/', 'http://x');
    return u.searchParams.get(name) || '';
  } catch {
    return '';
  }
}

/** The last path segment of the request (for /api/claim/<action> without a rewrite). */
export function lastSegment(req) {
  try {
    const parts = new URL(req.url || '/', 'http://x').pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] || '';
  } catch {
    return '';
  }
}

/** The JSON body as an object; { bad: true } for anything else. Vercel parses JSON into req.body. */
export function readBody(req, max = 4000) {
  let b = req.body;
  if (b === undefined || b === null || b === '') return {};
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    if (b.length > max) return { bad: true };
    try {
      b = JSON.parse(b);
    } catch {
      return { bad: true };
    }
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { bad: true };
  return b;
}

export function authorized(req, secret) {
  if (!secret) return false; // no secret configured: nobody gets in
  const h = req.headers && (req.headers.authorization || req.headers.Authorization);
  const given = Buffer.from(String(Array.isArray(h) ? h[0] : h || ''));
  const want = Buffer.from(`Bearer ${secret}`);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Turns a database failure into a calm answer. Never forwards the raw error.
 * 42P01 = undefined_table: the first crank (or launch) has not created the tables yet.
 */
export function dbFailure(res, err) {
  const code = err && (err.code || (err.cause && err.cause.code));
  const msg = String((err && err.message) || '');
  if (code === '42P01' || /relation .* does not exist/i.test(msg)) {
    return send(res, 503, { ok: false, error: 'tables_not_created', message: 'The first crank run creates the tables.' });
  }
  return send(res, 502, { ok: false, error: 'database_unreachable', message: 'Try again in a minute.' });
}

export const noDb = (res) => send(res, 503, { ok: false, error: 'database_not_configured', message: 'DATABASE_URL is not set.' });
export const noSeed = (res) => send(res, 503, { ok: false, error: 'not_configured', message: 'MASTER_SEED is missing or shorter than 32 bytes of hex.' });

export const solscanTx = (sig) => (sig ? `https://solscan.io/tx/${sig}` : null);
