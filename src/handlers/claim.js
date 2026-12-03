// The developer claims their app's coin fees.
//   POST /api/claim/code    {appId | url, wallet} -> {ok, code, where}: put the code in ONE of the
//        places listed in `where` (App Store description, What's New, website, .well-known file)
//   POST /api/claim/check   {appId | url, wallet} -> a FRESH App Store lookup, then the places in
//        order; code found -> the wallet is the payout wallet and what is owed is paid now.
//        App Store unreadable -> {ok:false, reason:"appstore_unreachable", queued:true} and a
//        manual review row. A website that cannot be read is just "no code there" (fail closed).
//   POST /api/claim/approve (Bearer CRON_SECRET) {} -> open reviews; {id} -> approve + pay;
//        {id, reject:true} -> reject.
// (vercel.json rewrites /api/claim/<action> to /api/claim?action=<action>.)

import { makeChain } from '../chain.js';
import { claimCode, isWallet } from '../claim.js';
import { loadConfig } from '../config.js';
import { allow, authorized, dbFailure, lastSegment, noDb, noSeed, query, readBody, send } from '../http.js';
import { makeKeys } from '../keys.js';
import { neonStore } from '../neon.js';
import { payNow } from '../payout.js';
import { makeAppStore, parseAppId } from '../appstore.js';
import { findClaimCode, wellKnownUrl } from '../proof.js';
import { makeWeb } from '../web.js';
import { nowSec, realClock } from '../util.js';
import { cachedApp } from './app.js';

let sharedAppStore = null;
const ACTIONS = ['code', 'check', 'approve'];

/** Where the code may go, for this app (the website places only when the App Store lists one). */
export function placesFor(app) {
  const out = [
    { place: 'app_store_description', url: null, how: "App Store Connect -> your app -> the version's Description. Apple can take a few hours to show the change." },
    { place: 'app_store_whats_new', url: null, how: "App Store Connect -> your app -> What's New in This Version (goes live with the next approved version)." },
  ];
  const site = app && app.sellerUrl;
  if (site) {
    out.push({ place: 'website', url: site, how: 'Anywhere in the HTML of your Developer Website (the one set in App Store Connect).' });
    out.push({ place: 'well_known', url: wellKnownUrl(site), how: 'A plain text file at this address that contains the code.' });
  }
  return out;
}

export function create({
  cfg = loadConfig,
  store = (c) => neonStore(c.databaseUrl),
  keys = (c) => makeKeys(c.seed),
  chain = (c) => makeChain({ rpcUrl: c.rpcUrl }),
  appstore = () => sharedAppStore || (sharedAppStore = makeAppStore()),
  web = () => makeWeb(),
  clock = realClock,
} = {}) {
  async function setAndPay(deps, coin, wallet, reason) {
    const { store: db, clock: clk } = deps;
    const updated = await db.setPayoutWallet({ appId: coin.app_id, wallet, now: nowSec(clk) });
    if (!updated) return null;
    await db.closeClaims({ appId: coin.app_id, now: nowSec(clk) });
    const payout = await payNow(deps, updated, reason);
    return { updated, payout };
  }

  return async function claim(req, res) {
    if (!allow(req, res, ['POST'])) return;
    let c;
    try {
      c = cfg();
    } catch {
      return send(res, 500, { ok: false, error: 'configuration could not be read' });
    }
    const q = query(req, 'action');
    const action = ACTIONS.includes(q) ? q : ACTIONS.includes(lastSegment(req)) ? lastSegment(req) : null;
    if (!action) return send(res, 404, { ok: false, error: 'unknown_action', message: 'Use /api/claim/code, /check or /approve.' });
    const body = readBody(req);
    if (body.bad) return send(res, 400, { ok: false, error: 'bad_body', message: 'Send JSON.' });
    const k = keys(c);
    if (!k) return noSeed(res);
    const db = store(c);
    if (!db) return noDb(res);
    const deps = { cfg: c, keys: k, store: db, chain: null, clock };
    const rpc = () => deps.chain || (deps.chain = chain(c));

    try {
      if (action === 'approve') {
        if (!authorized(req, c.cronSecret)) return send(res, 401, { ok: false, error: 'unauthorized' });
        if (body.id === undefined) return send(res, 200, { ok: true, open: await db.openClaims() });
        if (!/^\d{1,18}$/.test(String(body.id))) return send(res, 400, { ok: false, error: 'bad_id' });
        const row = await db.getClaim(String(body.id));
        if (!row || row.status !== 'pending') return send(res, 404, { ok: false, error: 'no_open_claim' });
        if (body.reject === true) {
          await db.decideClaim({ id: row.id, status: 'rejected', now: nowSec(clock) });
          return send(res, 200, { ok: true, id: row.id, status: 'rejected' });
        }
        const coin = await db.getCoin(row.app_id);
        if (!coin || coin.status !== 'live') return send(res, 404, { ok: false, error: 'no_coin' });
        await db.decideClaim({ id: row.id, status: 'approved', now: nowSec(clock) });
        rpc();
        const done = await setAndPay(deps, coin, row.wallet, 'claim');
        return send(res, 200, { ok: true, id: row.id, status: 'approved', appId: row.app_id, wallet: row.wallet, payout: done ? done.payout : null });
      }

      const appId = parseAppId(body.appId || body.url);
      if (!appId) return send(res, 400, { ok: false, error: 'bad_app', message: 'Paste the App Store link of the app.' });
      if (!isWallet(body.wallet)) return send(res, 400, { ok: false, error: 'bad_wallet', message: 'That is not a Solana wallet address.' });
      const code = claimCode(appId, body.wallet, c.seed);
      const coin = await db.getCoin(appId);

      if (action === 'code') {
        let app = null;
        try {
          app = await cachedApp({ store: db, appstore: appstore(c), clock }, appId);
        } catch {
          app = null; // best effort: the code does not depend on it
        }
        return send(res, 200, {
          ok: true, appId, wallet: body.wallet, code,
          app: app ? { id: app.id, name: app.name, developer: app.developer, sellerUrl: app.sellerUrl } : null,
          website: app ? (app.sellerUrl ? 'listed' : 'none') : 'unknown',
          where: placesFor(app),
          coin: coin ? { mint: coin.mint, ticker: coin.ticker, status: coin.status, claimed: !!coin.payout_wallet } : null,
        });
      }

      // check
      if (!coin || coin.status !== 'live') return send(res, 404, { ok: false, error: 'no_coin', message: 'This app has no live coin yet.' });
      if (coin.payout_wallet === body.wallet) {
        return send(res, 200, { ok: true, claimed: true, already: true, appId, wallet: body.wallet });
      }
      let app;
      try {
        app = await appstore(c).lookup(appId); // always fresh for a claim, never the cache
      } catch (err) {
        if (err && err.reason === 'not_found') return send(res, 404, { ok: false, error: 'app_not_found', reason: 'app_not_found', message: 'The App Store does not know that app.' });
        const queued = await db.queueClaim({ appId, wallet: body.wallet, reason: 'appstore_unreachable', now: nowSec(clock) });
        return send(res, 200, { ok: false, reason: 'appstore_unreachable', queued: true, review_id: queued ? queued.id : null, message: 'The App Store could not be read right now. Your claim is queued for a manual check.' });
      }
      const proof = await findClaimCode({ app, code, web: web(c) });
      if (!proof.found) {
        const message = proof.website === 'none'
          ? `This app lists no developer website on the App Store, so only the description or What's New can hold the code. Put ${code} there, then check again (Apple can take a few hours to show an edit).`
          : `${code} was not found. Put it in the App Store description or What's New, on your website, or in ${wellKnownUrl(app.sellerUrl)}, then check again.`;
        return send(res, 200, { ok: false, reason: 'code_not_found', code, website: proof.website, checked: proof.checked, where: placesFor(app), message });
      }
      rpc();
      const done = await setAndPay(deps, coin, body.wallet, 'claim');
      if (!done) return send(res, 409, { ok: false, reason: 'coin_not_live' });
      return send(res, 200, { ok: true, claimed: true, appId, wallet: body.wallet, found_in: proof.where, found_url: proof.url || null, payout: done.payout });
    } catch (err) {
      return dbFailure(res, err);
    }
  };
}

export default create();
