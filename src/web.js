// Reading a developer's website for a claim code, safely.
//   fetchText(url) -> { url, status, text }  (text = at most 1 MB of the body, as UTF-8)
// The guard (SSRF):
//   - http and https only, no user:password@, default ports only;
//   - "localhost" / "*.localhost" and IP literals in private, loopback, link-local, CGNAT,
//     multicast or reserved ranges are refused before anything is sent;
//   - host names are resolved by OUR lookup at connect time: if ANY address the name resolves to
//     is in such a range the connection is refused (no gap between the check and the connect);
//   - redirects are followed by hand, at most 3, each new URL checked again;
//   - 8 s for the whole read, 1 MB at most.
// Every failure is a WebError: reason 'blocked' (the guard said no), 'unreachable', 'bad_status'.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const WEB_TIMEOUT_MS = 8_000;
export const WEB_MAX_BYTES = 1024 * 1024;
export const WEB_MAX_REDIRECTS = 3;
const UA = 'Mozilla/5.0 (compatible; SHIPPED-claim-check/1.0; +https://shippedpad.fun)';

export class WebError extends Error {
  constructor(reason, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
  }
}

function v4Parts(ip) {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

function privateV4([a, b, c]) {
  return (
    a === 0 || // "this" network
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expands an IPv6 address to 8 groups of numbers, or null. */
function v6Groups(ip) {
  let text = ip.toLowerCase().split('%')[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const p = v4Parts(dotted[1]);
    if (!p) return null;
    const hex = (n) => n.toString(16);
    text = `${text.slice(0, -dotted[1].length)}${hex((p[0] << 8) | p[1])}:${hex((p[2] << 8) | p[3])}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const read = (s) => (s ? s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = read(halves[0]);
  const rest = halves.length === 2 ? read(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) return null;
  return groups;
}

/** True for every address a server-side fetch must never reach. Unparseable counts as private. */
export function isPrivateAddress(ip) {
  if (typeof ip !== 'string') return true;
  const kind = net.isIP(ip.split('%')[0]);
  if (kind === 4) return privateV4(v4Parts(ip));
  if (kind !== 6) return true;
  const g = v6Groups(ip);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d): judge the v4 part
  const embedded = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return privateV4(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b) return privateV4(embedded);
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return privateV4([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  return false;
}

/** The URL as one we may fetch, or a WebError('blocked'). */
export function checkUrl(input) {
  let u;
  try {
    u = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw new WebError('blocked', 'not a URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new WebError('blocked', 'only http and https');
  if (u.username || u.password) throw new WebError('blocked', 'credentials in the URL');
  if (u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))) throw new WebError('blocked', 'only the default port');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) throw new WebError('blocked', 'no host');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new WebError('blocked', 'local host name');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new WebError('blocked', 'private address');
  } else if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    throw new WebError('blocked', 'not a public host name'); // single labels ("intranet") and odd forms
  }
  return u;
}

/**
 * A dns.lookup-compatible function that refuses names resolving to any private address.
 * `lookupImpl` is dns.lookup by default (tests pass a fake one).
 */
export function guardedLookup(lookupImpl = dns.lookup) {
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = typeof options === 'number' ? { family: options } : options || {};
    lookupImpl(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = (Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(String(addresses)) }]).filter((a) => a && a.address);
      if (!list.length) return callback(Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' }));
      if (list.some((a) => isPrivateAddress(a.address))) {
        return callback(Object.assign(new Error(`${hostname} resolves to a private address`), { code: 'EBLOCKED' }));
      }
      if (opts.all) return callback(null, list.map((a) => ({ address: a.address, family: a.family || net.isIP(a.address) })));
      return callback(null, list[0].address, list[0].family || net.isIP(list[0].address));
    });
  };
}

/** One GET with node:http(s): our lookup, no automatic redirects, size and time limits. */
export function nodeTransport(url, { lookup, deadline, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const left = Math.max(1, deadline - Date.now());
    const req = mod.request(url, {
      method: 'GET',
      lookup,
      headers: { 'User-Agent': UA, Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5', 'Accept-Encoding': 'identity' },
      timeout: left,
      agent: false,
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), left);
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      const done = () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      };
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return done();
      }
      res.on('data', (chunk) => {
        if (size >= maxBytes) return;
        const take = chunk.subarray(0, maxBytes - size);
        chunks.push(take);
        size += take.length;
        if (size >= maxBytes) {
          done();
          res.destroy();
        }
      });
      res.on('end', done);
      res.on('error', (err) => {
        clearTimeout(timer);
        if (size >= maxBytes) return;
        reject(err);
      });
    });
    req.end();
  });
}

/**
 * makeWeb({ lookupImpl, transport, timeoutMs, maxBytes, maxRedirects })
 * `transport(url, { lookup, deadline, maxBytes })` -> { status, headers, body } is node:http(s)
 * by default; it MUST resolve names through `lookup` (the guard).
 */
export function makeWeb({ lookupImpl = dns.lookup, transport = nodeTransport, timeoutMs = WEB_TIMEOUT_MS, maxBytes = WEB_MAX_BYTES, maxRedirects = WEB_MAX_REDIRECTS, now = () => Date.now() } = {}) {
  const lookup = guardedLookup(lookupImpl);
  return {
    async fetchText(input) {
      const deadline = now() + timeoutMs;
      let url = checkUrl(input);
      for (let hop = 0; ; hop += 1) {
        let res;
        try {
          res = await transport(url, { lookup, deadline, maxBytes });
        } catch (err) {
          if (err && (err.code === 'EBLOCKED' || err.reason === 'blocked')) throw new WebError('blocked', 'private address');
          throw new WebError('unreachable', err && err.code ? err.code : 'network');
        }
        const status = Number(res && res.status);
        if (status >= 300 && status < 400) {
          const loc = res.headers && (res.headers.location || res.headers.Location);
          if (!loc) throw new WebError('bad_status', `redirect ${status} without a location`);
          if (hop >= maxRedirects) throw new WebError('unreachable', 'too many redirects');
          let next;
          try {
            next = new URL(Array.isArray(loc) ? loc[0] : String(loc), url);
          } catch {
            throw new WebError('blocked', 'bad redirect');
          }
          url = checkUrl(next);
          continue;
        }
        if (status < 200 || status >= 300) throw new WebError('bad_status', `status ${status}`);
        const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || '');
        return { url: url.href, status, text: body.subarray(0, maxBytes).toString('utf8') };
      }
    },
  };
}
