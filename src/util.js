// Small things shared by the crank steps and the handlers.

/** A short, safe description of an error: no stack, no URLs, none of the configured secrets. */
export function brief(err, secrets = []) {
  let text = err && err.message ? `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message}` : String(err);
  text = scrub(text, secrets);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export function scrub(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/https?:\/\/[^\s"']+/gi, '[url]')
    .replace(/api-key=[^\s&"']+/gi, 'api-key=[redacted]');
}

export const nowSec = (clock) => Math.floor(clock.now() / 1000);

export const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export const big = (v) => (v === null || v === undefined || v === '' ? 0n : BigInt(String(v).split('.')[0]));

/** Lamports (BigInt or decimal string) as a SOL number with 9 decimals at most. */
export const solNumber = (lamports) => Number(big(lamports)) / 1e9;

/** "1.5" | 1.5 -> 1500000000n; null for anything that is not a plain non-negative decimal. */
export function solToLamports(v) {
  const text = typeof v === 'number' ? (Number.isFinite(v) && v >= 0 ? v.toFixed(9) : '') : String(v ?? '').trim();
  const m = /^(\d{1,6})(?:\.(\d{0,9})\d*)?$/.exec(text);
  if (!m) return null;
  return BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] || '').padEnd(9, '0') || '0');
}

export const wasRefused = (err) =>
  !!err && ((err.rpcCode !== undefined && err.rpcCode !== null) || /sendTransaction: -?\d+/.test(String(err.message || '')));
