// Jupiter (lite-api.jup.ag): quote + swap transaction for the burn wallet's SOL -> $SHIPPED,
// and token search for the board's market caps. `fetchImpl` is injected. Nothing here signs or
// sends anything.

import { JUP_BASE, MAX_SWAP_PRIORITY_LAMPORTS, MCAP_CACHE_MS, SLIPPAGE_BPS } from './constants.js';

const caps = new Map(); // mint -> { at, mcap, price } (one Vercel instance)

export function makeJupiter({ base = JUP_BASE, apiKey = null, fetchImpl = globalThis.fetch } = {}) {
  async function call(url, { method = 'GET', body = null, timeoutMs = 8000 } = {}) {
    let res;
    try {
      const headers = body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' };
      if (apiKey) headers['x-api-key'] = apiKey;
      res = await fetchImpl(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, status: 0, json: null };
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not json */
    }
    return { ok: res.ok, status: res.status, json };
  }

  return {
    /** inputMint -> outputMint for exactly `amount` (raw units in). null = no route (or Jupiter said no). */
    async quote({ inputMint, outputMint, amount, slippageBps = SLIPPAGE_BPS }) {
      const url =
        `${base}/swap/v1/quote?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}` +
        `&amount=${BigInt(amount).toString()}&slippageBps=${Math.floor(slippageBps)}&swapMode=ExactIn&restrictIntermediateTokens=true`;
      const r = await call(url);
      const j = r.json;
      if (!r.ok || !j || j.error || j.errorCode || !j.outAmount) return null;
      if (j.inputMint && j.inputMint !== inputMint) return null;
      if (j.outputMint && j.outputMint !== outputMint) return null;
      if (j.inAmount && String(j.inAmount) !== BigInt(amount).toString()) return null;
      try {
        if (BigInt(String(j.outAmount)) <= 0n) return null;
      } catch {
        return null;
      }
      return j;
    },
    /** The unsigned swap transaction for a quote. Throws when Jupiter does not return one. */
    async swapTransaction({ quote, user }) {
      const r = await call(`${base}/swap/v1/swap`, {
        method: 'POST',
        timeoutMs: 12000,
        body: {
          quoteResponse: quote,
          userPublicKey: user,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: MAX_SWAP_PRIORITY_LAMPORTS, priorityLevel: 'high' } },
        },
      });
      if (!r.ok || !r.json || !r.json.swapTransaction) throw new Error(`jupiter swap: status ${r.status}`);
      const lv = Number(r.json.lastValidBlockHeight);
      return { swapTransaction: r.json.swapTransaction, lastValidBlockHeight: Number.isFinite(lv) && lv > 0 ? lv : null };
    },
    /**
     * Market cap + USD price per mint from tokens/v2/search (comma-separated mints, 100 per
     * call), cached for 60 seconds. Map(mint -> { mcap, price }); unknown mints are left out.
     */
    async marketCaps(mints, now = Date.now()) {
      const out = new Map();
      const want = [];
      for (const m of new Set(mints)) {
        const c = caps.get(m);
        if (c && now - c.at < MCAP_CACHE_MS) {
          if (c.mcap !== null || c.price !== null) out.set(m, { mcap: c.mcap, price: c.price });
        } else want.push(m);
      }
      for (let i = 0; i < want.length; i += 100) {
        const part = want.slice(i, i + 100);
        const r = await call(`${base}/tokens/v2/search?query=${part.map(encodeURIComponent).join(',')}`, { timeoutMs: 5000 });
        const list = r.ok && Array.isArray(r.json) ? r.json : [];
        const found = new Map(list.filter((t) => t && typeof t.id === 'string').map((t) => [t.id, t]));
        for (const m of part) {
          const t = found.get(m);
          const num = (v) => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);
          const v = { mcap: t ? num(t.mcap ?? t.fdv) : null, price: t ? num(t.usdPrice) : null };
          if (r.ok) caps.set(m, { at: now, ...v });
          if (v.mcap !== null || v.price !== null) out.set(m, v);
        }
      }
      return out;
    },
  };
}

export const clearCapCache = () => caps.clear();
