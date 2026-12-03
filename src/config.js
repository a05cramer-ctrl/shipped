// Configuration: everything comes from the environment. The site's own config.js is not read.
// Key material (`seed`) is only read by keys.js and claim.js; tokens are only sent as headers.

import { CRANK_BUDGET_MS, DEFAULT_SITE_URL, JUP_BASE, PUBLIC_RPC } from './constants.js';

const BASE58_32 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const env = (e, k) => {
  const v = e[k];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

const heliusUrl = (key) => `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;

function siteUrl(text) {
  if (!text) return DEFAULT_SITE_URL;
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'https:') return DEFAULT_SITE_URL;
    return `https://${u.host}`;
  } catch {
    return DEFAULT_SITE_URL;
  }
}

export function loadConfig({ env: e = process.env } = {}) {
  const heliusKey = env(e, 'HELIUS_API_KEY');
  const rpcEnv = env(e, 'RPC_URL');
  const mint = env(e, 'SHIPPED_MINT');
  return {
    rpcUrl: rpcEnv || (heliusKey ? heliusUrl(heliusKey) : PUBLIC_RPC),
    seed: env(e, 'MASTER_SEED'),
    cronSecret: env(e, 'CRON_SECRET'),
    databaseUrl: env(e, 'DATABASE_URL'),
    filebaseToken: env(e, 'FILEBASE_IPFS_TOKEN'),
    shippedMint: mint && BASE58_32.test(mint) ? mint : null,
    siteUrl: siteUrl(env(e, 'SITE_URL')),
    jupBase: JUP_BASE,
    budgetMs: CRANK_BUDGET_MS,
  };
}

/** Values that must never show up in an answer or a log line. */
export const secretsOf = (cfg) => [cfg.seed, cfg.cronSecret, cfg.databaseUrl, cfg.rpcUrl, cfg.filebaseToken].filter(Boolean);
