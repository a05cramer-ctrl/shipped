// Launch a coin for an App Store app.
//   validateLaunch(body)    -> { appId, ticker | null, devBuy, user } | { error }
//                              (no ticker: one is made from the app name, see defaultTicker)
//   prepareLaunch(deps, in) -> App Store lookup -> IPFS (512 px icon + metadata) -> fresh mint key ->
//                              create_v2 (+ dev buy) with creator = the app's vault and the
//                              launcher as payer -> partially signed (mint) -> pending row
//   confirmLaunch(deps,sig) -> the launch transaction landed: pending -> live
// deps = { cfg, keys, store, chain, pump, appstore, ipfs, clock }.

import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { MAX_DEV_BUY_LAMPORTS, NAME_MAX, TICKER_MAX, TICKER_MIN } from './constants.js';
import { isWallet } from './claim.js';
import { parseMint } from './chain.js';
import { parseAppId } from './appstore.js';
import { buildLaunchTx } from './tx.js';
import { nowSec, solToLamports } from './util.js';

export class LaunchError extends Error {
  constructor(status, error, message) {
    super(message || error);
    this.status = status;
    this.error = error;
  }
}

const TICKER = new RegExp(`^[A-Z0-9]{${TICKER_MIN},${TICKER_MAX}}$`);

export function normalizeTicker(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim().replace(/^\$/, '').toUpperCase();
  return TICKER.test(t) ? t : null;
}

/**
 * The default ticker for an app name: letters and digits only (accents dropped), upper case,
 * cut to 10. "Google Maps - Transit & Food" -> "GOOGLEMAPS". null when fewer than 2 are left.
 */
export function defaultTicker(name) {
  const clean = (x) => x.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  // The brand is what comes before the store subtitle: "Duolingo: Learn Languages" -> "DUOLINGO".
  const brand = String(name || '').split(/\s*[:|]\s*|\s+[-\u2013\u2014]\s+/)[0];
  let t = '';
  for (const w of brand.split(/\s+/)) {
    const c = clean(w);
    if (!c) continue;
    if (t && (t + c).length > TICKER_MAX) break;
    t = (t + c).slice(0, TICKER_MAX);
  }
  if (t.length < TICKER_MIN) t = clean(String(name || '')).slice(0, TICKER_MAX);
  return t.length >= TICKER_MIN ? t : null;
}

export function validateLaunch(body) {
  const appId = parseAppId(body.url);
  if (!appId) return { error: 'bad_url', message: 'Paste an apps.apple.com/… app link.' };
  const noTicker = body.ticker === undefined || body.ticker === null || (typeof body.ticker === 'string' && body.ticker.trim() === '');
  const ticker = noTicker ? null : normalizeTicker(body.ticker);
  if (!noTicker && !ticker) return { error: 'bad_ticker', message: `Ticker: ${TICKER_MIN} to ${TICKER_MAX} letters or digits.` };
  const raw = body.devBuySol === undefined || body.devBuySol === null || body.devBuySol === '' ? '0' : body.devBuySol;
  const devBuy = solToLamports(raw);
  if (devBuy === null || devBuy > MAX_DEV_BUY_LAMPORTS) return { error: 'bad_dev_buy', message: 'Dev buy: 0 to 5 SOL.' };
  if (!isWallet(body.user)) return { error: 'bad_user', message: 'Connect a Solana wallet.' };
  return { appId, ticker, devBuy, user: body.user };
}

/** The app's name as it goes on chain: one line, at most 32 bytes (pump.fun's limit). */
export function coinName(name) {
  let n = String(name).replace(/\s+/g, ' ').trim();
  while (Buffer.byteLength(n, 'utf8') > NAME_MAX) n = n.slice(0, -1);
  return n.trim();
}

async function mintExists(chain, mint) {
  const a = await chain.getAccount(mint);
  return !!a && !!parseMint(a);
}

/** An existing coin for the app: null (free), or what to answer (409 unless it is free again). */
async function existing(deps, appId) {
  const { store, chain, clock } = deps;
  const coin = await store.getCoin(appId);
  if (!coin) return null;
  if (coin.status === 'live') return coin;
  if (await mintExists(chain, coin.mint)) {
    await store.markLive({ mint: coin.mint, now: nowSec(clock) });
    return { ...coin, status: 'live' };
  }
  const height = Number(await chain.blockHeight('finalized'));
  return height > Number(coin.last_valid) ? null : coin; // an unexpired pending launch still blocks
}

export async function prepareLaunch(deps, input) {
  const { cfg, keys, store, chain, pump, appstore, ipfs, clock } = deps;
  const { appId, devBuy, user } = input;
  const taken = await existing(deps, appId);
  if (taken) {
    throw Object.assign(new LaunchError(409, 'app_has_coin', taken.status === 'live' ? 'This app already has a coin.' : 'A launch for this app is in progress.'), {
      coin: { mint: taken.mint, ticker: taken.ticker, status: taken.status },
    });
  }
  let app;
  try {
    app = await appstore.lookup(appId);
  } catch (err) {
    if (err && err.reason === 'not_found') throw new LaunchError(404, 'app_not_found', 'The App Store does not know that app.');
    throw new LaunchError(502, 'appstore_unreachable', 'The App Store could not be reached. Try again in a minute.');
  }
  if (!app.icon) throw new LaunchError(422, 'app_has_no_icon', 'This app has no icon on the App Store.');
  const name = coinName(app.name);
  if (!name) throw new LaunchError(422, 'app_has_no_name', 'This app has no name on the App Store.');
  const ticker = input.ticker || defaultTicker(app.name);
  if (!ticker) throw new LaunchError(400, 'bad_ticker', `Pick a ticker: ${TICKER_MIN} to ${TICKER_MAX} letters or digits.`);
  let up;
  try {
    up = await ipfs.uploadCoin({ app: { ...app, name }, symbol: ticker, siteUrl: cfg.siteUrl });
  } catch {
    throw new LaunchError(502, 'ipfs_unavailable', 'The coin image could not be uploaded. Try again in a minute.');
  }
  const vault = keys.vault(appId).publicKey.toBase58();
  const mint = Keypair.generate();
  const { global, feeConfig } = await pump.globals();
  const { instructions, tokens } = await pump.launchInstructions({
    global, feeConfig, mint: mint.publicKey, name, symbol: ticker, uri: up.uri, creator: vault, user, devBuyLamports: devBuy,
  });
  const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();
  const built = buildLaunchTx({ user, mint, instructions, blockhash });
  const height = Number(await chain.blockHeight('finalized'));
  const row = await store.reserveLaunch({
    appId, mint: mint.publicKey.toBase58(), ticker, name, developer: app.developer || null, image: up.image, uri: up.uri, vault, launcher: user,
    devBuy, lastValid: lastValidBlockHeight, height, now: nowSec(clock),
  });
  if (!row) throw new LaunchError(409, 'app_has_coin', 'This app already has a coin.');
  return {
    ok: true,
    tx: built.tx,
    mint: row.mint,
    app: { id: appId, name, icon: app.icon, developer: app.developer || null },
    ticker,
    vault,
    dev_buy_sol: Number(devBuy) / 1e9,
    dev_buy_tokens: tokens.toString(),
    metadata_uri: up.uri,
    last_valid_block_height: lastValidBlockHeight,
  };
}

const SIG = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
export const isSignature = (v) => {
  if (typeof v !== 'string' || !SIG.test(v)) return false;
  try {
    return bs58.decode(v).length === 64;
  } catch {
    return false;
  }
};

/** Every account key of a getTransaction (json) answer: static, then loaded writable/readonly. */
export function txKeys(tx) {
  const stat = (tx && tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) || [];
  const loaded = (tx && tx.meta && tx.meta.loadedAddresses) || {};
  return [...stat, ...(loaded.writable || []), ...(loaded.readonly || [])].map((k) => (typeof k === 'string' ? k : k && k.pubkey)).filter(Boolean);
}

/** -> { ok, status: 'live' | 'pending' | 'failed' | 'unknown', mint? } */
export async function confirmLaunch(deps, sig) {
  const { store, chain, clock } = deps;
  const tx = await chain.getTransaction(sig);
  if (!tx) return { ok: false, status: 'pending', message: 'Not on chain yet. The crank also picks it up by itself.' };
  const keysIn = txKeys(tx);
  const n = tx.transaction && tx.transaction.message && tx.transaction.message.header ? tx.transaction.message.header.numRequiredSignatures : 0;
  const signers = keysIn.slice(0, n);
  const coins = await store.pendingByMints(signers);
  if (!coins.length) {
    const known = (await Promise.all(signers.map((k) => store.coinByMint(k)))).find(Boolean);
    if (known) return { ok: known.status === 'live', status: known.status, mint: known.mint };
    return { ok: false, status: 'unknown', message: 'That transaction is not a SHIPPED launch.' };
  }
  const coin = coins[0];
  if (tx.meta && tx.meta.err) return { ok: false, status: 'failed', mint: coin.mint, message: 'The launch transaction failed on chain.' };
  if (!(await mintExists(chain, coin.mint))) return { ok: false, status: 'pending', mint: coin.mint };
  await store.markLive({ mint: coin.mint, sig, now: nowSec(clock) });
  return { ok: true, status: 'live', mint: coin.mint, app: coin.app_id };
}
