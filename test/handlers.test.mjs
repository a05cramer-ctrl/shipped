// Every endpoint's answers (status + JSON shape) with injected fakes.

import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { create as createApp } from '../src/handlers/app.js';
import { create as createSearch } from '../src/handlers/search.js';
import { create as createLaunch } from '../src/handlers/launch.js';
import { create as createBoard } from '../src/handlers/board.js';
import { create as createCoin } from '../src/handlers/coin.js';
import { create as createStats } from '../src/handlers/stats.js';
import { create as createClaim } from '../src/handlers/claim.js';
import { create as createCrank } from '../src/handlers/crank.js';
import { claimCode } from '../src/claim.js';
import { makeKeys } from '../src/keys.js';
import { runCrank } from '../src/crank.js';
import { FakeChain, FakeJupiter, SECRET, SEED, appId, call, closeStore, fakeClock, fakeAppStore, fakeIpfs, fakePump, fakeWeb, freshStore, itunesResult, mintOf, wallet } from './fakes.mjs';

const keys = makeKeys(SEED);
const SOL = 1_000_000_000n;
const DAFT = appId('daft app');
const ICON = `https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/${DAFT}/AppIcon-512x512bb.jpg`;
const LINK = `https://apps.apple.com/us/app/daft-app/id${DAFT}`;
const auth = { authorization: `Bearer ${SECRET}` };
test.after(closeStore);

async function world() {
  const store = await freshStore();
  await store.ensureSchema();
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const pump = fakePump(chain);
  const jup = new FakeJupiter(chain);
  const appstore = fakeAppStore({ us: new Map([[DAFT, itunesResult(DAFT)]]) });
  const web = fakeWeb();
  const ipfs = fakeIpfs();
  const cfg = { seed: SEED, cronSecret: SECRET, databaseUrl: 'postgres://fake', filebaseToken: 'fb-token', siteUrl: 'https://shippedpad.fun', shippedMint: null, jupBase: 'https://jup.invalid', budgetMs: 45_000 };
  chain.fund(keys.ops().publicKey.toBase58(), SOL / 10n);
  const f = { cfg: () => cfg, store: () => store, keys: () => keys, chain: () => chain, pump: () => pump, jup: () => jup, appstore: () => appstore, web: () => web, ipfs: () => ipfs, clock };
  return { cfg, store, clock, chain, pump, jup, appstore, web, ipfs, f };
}

async function liveCoin(w, id, label, fees = 0n) {
  const mint = mintOf(label);
  const vault = keys.vault(id).publicKey.toBase58();
  await w.store.reserveLaunch({ appId: id, mint, ticker: label.toUpperCase().slice(0, 10), name: label, image: 'https://ipfs.io/ipfs/x', uri: 'https://ipfs.io/ipfs/m', vault, launcher: wallet('l'), devBuy: 0n, lastValid: 1, height: 0, now: 100 });
  await w.store.markLive({ mint, now: 101 });
  w.pump.creators.set(mint, vault);
  w.chain.addMint(mint);
  if (fees) w.chain.creatorFees.set(vault, fees);
  return { mint, vault };
}

const post = (url, body, headers = {}) => ({ method: 'POST', url, body, headers });

test('every endpoint: OPTIONS 204 with CORS, wrong method 405', async () => {
  const w = await world();
  const handlers = { app: createApp(w.f), search: createSearch(w.f), launch: createLaunch(w.f), board: createBoard(w.f), coin: createCoin(w.f), stats: createStats(w.f), claim: createClaim(w.f), crank: createCrank(w.f) };
  for (const [name, h] of Object.entries(handlers)) {
    const o = await call(h, { method: 'OPTIONS' });
    assert.equal(o.statusCode, 204, name);
    assert.equal(o.headers['access-control-allow-origin'], '*');
    const wrong = ['launch', 'claim', 'crank'].includes(name) ? 'GET' : 'DELETE';
    const r = await call(h, { method: wrong });
    assert.equal(r.statusCode, 405, name);
    assert.equal(r.body.error, 'method_not_allowed');
  }
});

test('GET /api/app: App Store lookup cached 6 h, stale copy when Apple is down, 404, coin when there is one', async () => {
  const w = await world();
  const h = createApp(w.f);
  assert.equal((await call(h, { url: '/api/app?url=nope' })).body.error, 'bad_url');
  const missing = await call(h, { url: `/api/app?url=id${appId('nobody')}` });
  assert.deepEqual([missing.statusCode, missing.body.error], [404, 'app_not_found']);
  const url = encodeURIComponent(`${LINK}?uo=4`);
  const r = await call(h, { url: `/api/app?url=${url}` });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, {
    ok: true, id: DAFT, name: 'Daft App', icon: ICON, developer: 'Daft Labs Inc.', developerId: '284882218', sellerUrl: 'https://daftlabs.example/',
    genre: 'Music', rating: 4.71234, ratings: 125_000, price: 'Free', bundleId: 'com.daftlabs.app', version: '3.2.1',
    url: `https://apps.apple.com/us/app/daft-app/id${DAFT}?uo=4`, released: '2015-06-30T07:00:00Z', ticker: 'DAFTAPP',
    description: 'Make music with robots.', releaseNotes: 'Bug fixes.', coin: null,
  });
  assert.match(r.headers['cache-control'], /s-maxage=60/);
  const lookups = w.appstore.itunes.lookups();
  await call(h, { url: `/api/app?id=${DAFT}` });
  assert.equal(w.appstore.itunes.lookups(), lookups, 'second read from the cache');
  w.clock.tick(7 * 3600 * 1000);
  w.appstore.itunes.down = true;
  const stale = await call(h, { url: `/api/app?url=${url}` });
  assert.deepEqual([stale.statusCode, stale.body.name], [200, 'Daft App'], 'stale cache beats nothing');
  const fresh = createApp({ ...w.f, store: () => null });
  assert.deepEqual([(await call(fresh, { url: `/api/app?url=${url}` })).statusCode, (await call(fresh, { url: `/api/app?url=${url}` })).body.error], [502, 'appstore_unreachable']);
  w.appstore.itunes.down = false;
  const { mint } = await liveCoin(w, DAFT, 'daft');
  assert.deepEqual((await call(h, { url: `/api/app?url=${url}` })).body.coin, { mint, ticker: 'DAFT', status: 'live', claimed: false });
  assert.equal((await call(fresh, { url: `/api/app?url=${url}` })).body.coin, null, 'no database: no coin, still the app');
});

test('GET /api/search: up to 12 apps with has_coin; a link is looked up directly; Apple down 502', async () => {
  const w = await world();
  const h = createSearch(w.f);
  assert.equal((await call(h, { url: '/api/search' })).body.error, 'bad_query');
  assert.equal((await call(h, { url: `/api/search?q=${'x'.repeat(101)}` })).statusCode, 400);
  const ids = Array.from({ length: 15 }, (_, i) => appId(`s${i}`));
  w.appstore.itunes.search = [
    ...ids.map((id, i) => itunesResult(id, { name: `Daft ${i}`, description: 'long text' })),
    { wrapperType: 'track', kind: 'song', trackId: 1, trackName: 'not an app' },
  ];
  const { mint } = await liveCoin(w, ids[1], 'searched');
  const r = await call(h, { url: '/api/search?q=daft%20app' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.q, 'daft app');
  assert.equal(r.body.apps.length, 12);
  assert.deepEqual(r.body.apps.map((a) => a.has_coin).slice(0, 3), [false, true, false]);
  assert.deepEqual(r.body.apps[1].coin, { mint, ticker: 'SEARCHED', status: 'live', claimed: false });
  assert.equal(r.body.apps[0].coin, null);
  assert.equal(r.body.apps[0].ticker, 'DAFT0');
  assert.equal(r.body.apps[0].description, undefined, 'no long texts in a search');
  const q = new URL(w.appstore.itunes.calls.at(-1).url);
  assert.deepEqual([q.pathname, q.searchParams.get('term'), q.searchParams.get('entity'), q.searchParams.get('limit'), q.searchParams.get('country')], ['/search', 'daft app', 'software', '12', 'us']);

  const byLink = await call(h, { url: `/api/search?q=${encodeURIComponent(LINK)}` });
  assert.deepEqual(byLink.body.apps.map((a) => [a.id, a.has_coin]), [[DAFT, false]]);
  assert.deepEqual((await call(h, { url: `/api/search?q=${appId('none')}` })).body.apps, []);
  const noDb = await call(createSearch({ ...w.f, store: () => null }), { url: '/api/search?q=daft' });
  assert.equal(noDb.body.apps[1].has_coin, null, 'unknown, not a guessed false');
  w.appstore.itunes.down = true;
  assert.deepEqual([(await call(h, { url: '/api/search?q=daft' })).statusCode, (await call(h, { url: '/api/search?q=daft' })).body.error], [502, 'appstore_unreachable']);
});

test('POST /api/launch: validation, configuration, the transaction, 409; /confirm turns it live', async () => {
  const w = await world();
  const h = createLaunch(w.f);
  const user = Keypair.generate();
  const body = { url: `${LINK}?uo=4`, ticker: 'daft', devBuySol: 0.25, user: user.publicKey.toBase58() };
  assert.equal((await call(h, post('/api/launch', { ...body, ticker: 'x' }))).body.error, 'bad_ticker');
  assert.equal((await call(h, post('/api/launch', { ...body, devBuySol: 6 }))).body.error, 'bad_dev_buy');
  assert.equal((await call(h, post('/api/launch', 'not json'))).statusCode, 400);
  assert.equal((await call(createLaunch({ ...w.f, store: () => null }), post('/api/launch', body))).body.error, 'database_not_configured');
  assert.equal((await call(createLaunch({ ...w.f, keys: () => null }), post('/api/launch', body))).body.error, 'not_configured');
  const noIpfs = createLaunch({ ...w.f, cfg: () => ({ ...w.cfg, filebaseToken: null }) });
  assert.match((await call(noIpfs, post('/api/launch', body))).body.message, /FILEBASE_IPFS_TOKEN/);

  const r = await call(h, post('/api/launch', body));
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(typeof r.body.tx, 'string');
  assert.deepEqual(r.body.app, { id: DAFT, name: 'Daft App', icon: ICON, developer: 'Daft Labs Inc.' });
  assert.equal(w.ipfs.uploads[0].app.icon, ICON, 'the coin image is the app icon');
  assert.equal(r.body.ticker, 'DAFT');
  assert.equal(r.body.dev_buy_sol, 0.25);
  assert.equal(r.body.vault, keys.vault(DAFT).publicKey.toBase58());
  const busy = await call(h, post('/api/launch', body));
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.body.coin.status, 'pending');

  assert.equal((await call(h, post('/api/launch/confirm', { sig: 'nope' }))).body.error, 'bad_sig');
  const { sig } = w.chain.landLaunch(r.body.tx, user);
  const c = await call(h, post('/api/launch/confirm', { sig }));
  assert.deepEqual(c.body, { ok: true, status: 'live', mint: r.body.mint, app: DAFT });
  const viaQuery = await call(h, { method: 'POST', url: '/api/launch?action=confirm', body: { sig } });
  assert.equal(viaQuery.body.status, 'live');
  const live = await call(h, post('/api/launch', body));
  assert.deepEqual([live.statusCode, live.body.error, live.body.coin.status], [409, 'app_has_coin', 'live']);
  assert.equal((await call(h, post('/api/launch/confirm', { sig: bs58.encode(Buffer.alloc(64, 1)) }))).body.status, 'pending');
});

test('GET /api/board: live coins, sorted by market cap / new / fees, limit', async () => {
  const w = await world();
  const a = await liveCoin(w, appId('a'), 'alpha', SOL);
  const b = await liveCoin(w, appId('b'), 'beta', SOL * 3n);
  const c = await liveCoin(w, appId('c'), 'gamma');
  await w.store.raw(`UPDATE shipped_coins SET created_at = 200 WHERE mint = $1`, [c.mint]);
  await runCrank({ cfg: w.cfg, keys, store: w.store, chain: w.chain, pump: w.pump, jup: w.jup, clock: w.clock });
  w.jup.caps.set(a.mint, { mcap: 50_000, price: 0.00005 });
  w.jup.caps.set(b.mint, { mcap: 20_000, price: 0.00002 });
  const h = createBoard(w.f);
  const r = await call(h, { url: '/api/board' });
  assert.equal(r.body.sort, 'mcap');
  assert.deepEqual(r.body.coins.map((x) => x.ticker), ['ALPHA', 'BETA', 'GAMMA']);
  assert.deepEqual(Object.keys(r.body.coins[0]).sort(), ['app_id', 'app_image', 'app_name', 'developer', 'app_share_sol', 'claimed', 'created_at', 'fees_total_sol', 'mcap', 'mint', 'price_usd', 'status', 'ticker'].sort());
  assert.equal(r.body.coins[0].fees_total_sol, 1);
  assert.equal(r.body.coins[0].app_share_sol, 0.9);
  assert.equal(r.body.coins[2].mcap, null);
  assert.deepEqual((await call(h, { url: '/api/board?sort=fees' })).body.coins.map((x) => x.ticker), ['BETA', 'ALPHA', 'GAMMA']);
  assert.deepEqual((await call(h, { url: '/api/board?sort=new&limit=1' })).body.coins.map((x) => x.ticker), ['GAMMA']);
  assert.equal((await call(h, { url: '/api/board?sort=zzz&limit=9999' })).body.sort, 'mcap');
  const jupDown = createBoard({ ...w.f, jup: () => ({ marketCaps: async () => { throw new Error('down'); } }) });
  assert.equal((await call(jupDown, { url: '/api/board' })).body.coins.length, 3);
});

test('GET /api/coin: by mint or app, with the fee ledger and payouts', async () => {
  const w = await world();
  const id = appId('detail');
  const c = await liveCoin(w, id, 'detail', SOL);
  await w.store.setPayoutWallet({ appId: id, wallet: wallet('payee'), now: 5 });
  await runCrank({ cfg: w.cfg, keys, store: w.store, chain: w.chain, pump: w.pump, jup: w.jup, clock: w.clock });
  const h = createCoin(w.f);
  assert.equal((await call(h, { url: '/api/coin' })).statusCode, 400);
  assert.equal((await call(h, { url: `/api/coin?mint=${mintOf('none')}` })).statusCode, 404);
  const r = await call(h, { url: `/api/coin?app=${id}` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.coin.mint, c.mint);
  assert.equal(r.body.coin.vault, c.vault);
  assert.equal(r.body.coin.payout_wallet, wallet('payee'));
  assert.equal(r.body.coin.claimed, true);
  assert.equal(r.body.fees.length, 1);
  assert.deepEqual([r.body.fees[0].collected_sol, r.body.fees[0].app_sol, r.body.fees[0].burn_sol], [1, 0.9, 0.1]);
  assert.equal(r.body.payouts.length, 1);
  assert.equal(r.body.payouts[0].sol, 0.9 - 0.00089088);
  assert.equal(r.body.coin.app_owed_sol, 0.00089088);
  assert.equal((await call(h, { url: `/api/coin?mint=${c.mint}` })).body.coin.app_id, id);
});

test('GET /api/stats: totals', async () => {
  const w = await world();
  const id = appId('stats');
  await liveCoin(w, id, 'stats', SOL * 2n);
  await w.store.setPayoutWallet({ appId: id, wallet: wallet('s'), now: 5 });
  await runCrank({ cfg: w.cfg, keys, store: w.store, chain: w.chain, pump: w.pump, jup: w.jup, clock: w.clock });
  const r = await call(createStats(w.f), { url: '/api/stats' });
  assert.deepEqual(Object.keys(r.body).sort(), ['burned_shipped', 'claimed_apps', 'coins', 'fees_total_sol', 'last_crank', 'shipped_mint', 'ok', 'paid_to_apps_sol'].sort());
  assert.equal(r.body.coins, 1);
  assert.equal(r.body.fees_total_sol, 2);
  assert.equal(r.body.paid_to_apps_sol, 1.8 - 0.00089088);
  assert.equal(r.body.claimed_apps, 1);
  assert.equal(r.body.burned_shipped, 0);
  assert.equal((await call(createStats({ ...w.f, store: () => null }), {})).statusCode, 503);
});

const setDesc = (w, text, o = {}) => w.appstore.itunes.us.set(DAFT, itunesResult(DAFT, { description: text, ...o }));

test('claim: code -> App Store description -> check sets the wallet and pays what is owed at once', async () => {
  const w = await world();
  const c = await liveCoin(w, DAFT, 'daft', SOL);
  await runCrank({ cfg: w.cfg, keys, store: w.store, chain: w.chain, pump: w.pump, jup: w.jup, clock: w.clock });
  const h = createClaim(w.f);
  const payee = wallet('daft payout');
  assert.equal((await call(h, post('/api/claim/nope', {}))).statusCode, 404);
  assert.equal((await call(h, post('/api/claim/code', { url: 'x', wallet: payee }))).body.error, 'bad_app');
  assert.equal((await call(h, post('/api/claim/code', { appId: DAFT, wallet: 'x' }))).body.error, 'bad_wallet');
  const code = await call(h, post('/api/claim/code', { url: LINK, wallet: payee }));
  assert.equal(code.body.code, claimCode(DAFT, payee, SEED));
  assert.match(code.body.code, /^SHIPPED-[A-Z2-7]{6}$/);
  assert.equal(code.body.coin.status, 'live');
  assert.equal(code.body.website, 'listed');
  assert.deepEqual(code.body.app, { id: DAFT, name: 'Daft App', developer: 'Daft Labs Inc.', sellerUrl: 'https://daftlabs.example/' });
  assert.deepEqual(code.body.where.map((x) => [x.place, x.url]), [
    ['app_store_description', null], ['app_store_whats_new', null],
    ['website', 'https://daftlabs.example/'], ['well_known', 'https://daftlabs.example/.well-known/shipped.txt'],
  ]);

  const miss = await call(h, post('/api/claim/check', { appId: DAFT, wallet: payee }));
  assert.deepEqual([miss.body.ok, miss.body.reason, miss.body.code, miss.body.website], [false, 'code_not_found', code.body.code, 'checked']);
  assert.deepEqual(miss.body.checked.map((x) => [x.where, x.status]), [['app_store_description', 'no_code'], ['app_store_whats_new', 'no_code'], ['website', 'bad_status'], ['well_known', 'bad_status']]);
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, null);

  setDesc(w, `Make music with robots.\n\nClaim: ${code.body.code.toLowerCase()} thanks`);
  const lookups = w.appstore.itunes.lookups();
  const hit = await call(h, { method: 'POST', url: '/api/claim?action=check', body: JSON.stringify({ appId: DAFT, wallet: payee }) });
  assert.equal(hit.body.ok, true, JSON.stringify(hit.body));
  assert.equal(w.appstore.itunes.lookups(), lookups + 1, 'a claim always reads the App Store fresh');
  assert.equal(hit.body.claimed, true);
  assert.equal(hit.body.found_in, 'app_store_description');
  assert.equal(hit.body.payout.status, 'confirmed');
  assert.equal(hit.body.payout.sol, 0.9 - 0.00089088);
  assert.equal(w.chain.balance(payee), 900_000_000n - 890_880n);
  const row = await w.store.getCoin(DAFT);
  assert.equal(row.payout_wallet, payee);
  assert.equal((await w.store.payouts(DAFT, 5))[0].reason, 'claim');
  assert.equal((await call(h, post('/api/claim/check', { appId: DAFT, wallet: payee }))).body.already, true);

  // a new wallet only with a new code: here in What's New
  const other = wallet('new wallet');
  assert.equal((await call(h, post('/api/claim/check', { appId: DAFT, wallet: other }))).body.reason, 'code_not_found');
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, payee);
  setDesc(w, 'Make music with robots.', { releaseNotes: `Bug fixes. ${claimCode(DAFT, other, SEED)}` });
  const whatsNew = await call(h, post('/api/claim/check', { appId: DAFT, wallet: other }));
  assert.deepEqual([whatsNew.body.ok, whatsNew.body.found_in], [true, 'app_store_whats_new']);
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, other);
  assert.equal(c.mint, row.mint);
  assert.equal((await call(h, post('/api/claim/check', { appId: appId('no coin'), wallet: payee }))).body.error, 'no_coin');
});

test('claim: the code on the developer website or in /.well-known/shipped.txt; a page that cannot be read is no code', async () => {
  const w = await world();
  await liveCoin(w, DAFT, 'daft', SOL);
  const h = createClaim(w.f);
  const payee = wallet('site payee');
  const code = claimCode(DAFT, payee, SEED);
  const WK = 'https://daftlabs.example/.well-known/shipped.txt';
  w.web.pages.set('https://daftlabs.example/', Object.assign(new Error('unreachable: ETIMEDOUT'), { reason: 'unreachable' }));
  w.web.pages.set(WK, `${code}\n`);
  const r = await call(h, post('/api/claim/check', { url: LINK, wallet: payee }));
  assert.deepEqual([r.body.ok, r.body.found_in, r.body.found_url], [true, 'well_known', WK], JSON.stringify(r.body));
  assert.deepEqual(w.web.calls, ['https://daftlabs.example/', WK], 'homepage first, then .well-known');
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, payee);

  // the homepage, inside a meta tag
  const next = wallet('site payee 2');
  w.web.pages.set('https://daftlabs.example/', `<html><head><meta name="shipped" content="${claimCode(DAFT, next, SEED)}"></head><body>Daft</body></html>`);
  const home = await call(h, post('/api/claim/check', { url: LINK, wallet: next }));
  assert.deepEqual([home.body.ok, home.body.found_in], [true, 'website']);

  // the wrong wallet's code on the site does not count for another wallet
  const third = wallet('third');
  const miss = await call(h, post('/api/claim/check', { url: LINK, wallet: third }));
  assert.equal(miss.body.reason, 'code_not_found');
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, next);

  // no website on the App Store: only (a) applies, and the answer says so
  setDesc(w, 'Nothing here', { sellerUrl: null });
  const calls = w.web.calls.length;
  const none = await call(h, post('/api/claim/check', { url: LINK, wallet: third }));
  assert.deepEqual([none.body.reason, none.body.website], ['code_not_found', 'none']);
  assert.match(none.body.message, /no developer website/);
  assert.deepEqual(none.body.where.map((x) => x.place), ['app_store_description', 'app_store_whats_new']);
  assert.equal(w.web.calls.length, calls, 'no website: nothing fetched');
  const codeNone = await call(h, post('/api/claim/code', { url: LINK, wallet: third }));
  assert.equal(codeNone.body.website, 'none');
});

test('claim: App Store unreachable -> queued for review; not found -> 404; admin lists, approves (and pays) or rejects', async () => {
  const w = await world();
  await liveCoin(w, DAFT, 'daft', SOL);
  await runCrank({ cfg: w.cfg, keys, store: w.store, chain: w.chain, pump: w.pump, jup: w.jup, clock: w.clock });
  const h = createClaim(w.f);
  const payee = wallet('queued payee');
  setDesc(w, claimCode(DAFT, payee, SEED)); // even with the code there: the App Store could not be read
  w.appstore.itunes.status = 503;
  const r = await call(h, post('/api/claim/check', { appId: DAFT, wallet: payee }));
  assert.deepEqual([r.body.ok, r.body.reason, r.body.queued], [false, 'appstore_unreachable', true]);
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, null, 'fails closed: nothing set');
  w.appstore.itunes.status = 200;
  w.appstore.itunes.down = true;
  const again = await call(h, post('/api/claim/check', { appId: DAFT, wallet: payee }));
  assert.equal(again.body.review_id, r.body.review_id, 'one open review per app + wallet');
  const code = await call(h, post('/api/claim/code', { appId: DAFT, wallet: payee }));
  assert.deepEqual([code.body.ok, code.body.website, code.body.app], [true, 'unknown', null], 'the code does not need Apple');
  w.appstore.itunes.down = false;

  assert.equal((await call(h, post('/api/claim/approve', {}))).statusCode, 401);
  assert.equal((await call(h, post('/api/claim/approve', {}, { authorization: 'Bearer wrong-secret-xx' }))).statusCode, 401);
  const list = await call(h, post('/api/claim/approve', {}, auth));
  assert.deepEqual(list.body.open.map((x) => [x.app_id, x.wallet, x.reason]), [[DAFT, payee, 'appstore_unreachable']]);
  const ok = await call(h, post('/api/claim/approve', { id: r.body.review_id }, auth));
  assert.equal(ok.body.status, 'approved');
  assert.equal(ok.body.payout.status, 'confirmed');
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, payee);
  assert.equal((await call(h, post('/api/claim/approve', { id: r.body.review_id }, auth))).statusCode, 404, 'decided once');

  const other = wallet('rejected');
  w.appstore.itunes.down = true;
  const q2 = await call(h, post('/api/claim/check', { appId: DAFT, wallet: other }));
  w.appstore.itunes.down = false;
  const rej = await call(h, post('/api/claim/approve', { id: q2.body.review_id, reject: true }, auth));
  assert.equal(rej.body.status, 'rejected');
  assert.equal((await w.store.getCoin(DAFT)).payout_wallet, payee);

  // the app vanished from the App Store (both storefronts): 404, nothing queued
  w.appstore.itunes.us.delete(DAFT);
  const gone = await call(h, post('/api/claim/check', { appId: DAFT, wallet: wallet('late') }));
  assert.deepEqual([gone.statusCode, gone.body.error], [404, 'app_not_found']);
  assert.equal((await call(h, post('/api/claim/approve', {}, auth))).body.open.length, 0);
});

test('POST /api/crank: Bearer secret only; seed and database required; a summary otherwise', async () => {
  const w = await world();
  const h = createCrank(w.f);
  assert.equal((await call(h, { method: 'POST' })).statusCode, 401);
  assert.equal((await call(h, { method: 'POST', headers: { authorization: `Bearer ${SECRET}x` } })).statusCode, 401);
  assert.equal((await call(createCrank({ ...w.f, cfg: () => ({ ...w.cfg, cronSecret: null }) }), { method: 'POST', headers: { authorization: 'Bearer ' } })).statusCode, 401);
  assert.equal((await call(createCrank({ ...w.f, keys: () => null }), { method: 'POST', headers: auth })).body.error, 'not_configured');
  assert.equal((await call(createCrank({ ...w.f, store: () => null }), { method: 'POST', headers: auth })).statusCode, 503);
  const r = await call(h, { method: 'POST', headers: auth });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.ops, keys.ops().publicKey.toBase58());
  assert.equal(r.body.burn_wallet, keys.burn().publicKey.toBase58());
  assert.ok(!JSON.stringify(r.body).includes(SEED));
});
