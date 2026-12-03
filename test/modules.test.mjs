// The pure pieces and the adapters on their own, against fake fetch functions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { AppStoreError, isAppIcon, isAppId, makeAppStore, mapResult, parseAppId, parseLookup } from '../src/appstore.js';
import { base32, bioHasCode, claimCode, isWallet, normalizeBio } from '../src/claim.js';
import { planDistribute, split } from '../src/moves.js';
import { makeIpfs, metadataFor } from '../src/ipfs.js';
import { clearCapCache, makeJupiter } from '../src/jupiter.js';
import { derive, makeKeys, seedBytes } from '../src/keys.js';
import { coinName, defaultTicker, normalizeTicker, validateLaunch } from '../src/launch.js';
import { solToLamports, scrub } from '../src/util.js';
import { loadConfig } from '../src/config.js';
import { findClaimCode, wellKnownUrl } from '../src/proof.js';
import { checkUrl, guardedLookup, isPrivateAddress, makeWeb, nodeTransport, WebError } from '../src/web.js';
import http from 'node:http';
import dns from 'node:dns';
import { SEED, appId, fakeItunes, fakeWeb, itunesResult, wallet } from './fakes.mjs';

const ID = '1065803457'; // a well-formed App Store id
const ICON = `https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/${ID}/AppIcon-512x512bb.jpg`;

const reply = (json, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => json, text: async () => JSON.stringify(json) });

test('parseAppId: apps.apple.com and itunes.apple.com links in every shape, bare ids; nothing else', () => {
  for (const link of [
    `https://apps.apple.com/us/app/daft-app/id${ID}`,
    `https://apps.apple.com/us/app/daft-app/id${ID}?uo=4`,
    `https://apps.apple.com/gb/app/daft-app/id${ID}?platform=iphone&see-all=reviews`,
    `apps.apple.com/us/app/daft-app/id${ID}`,
    `http://apps.apple.com/de/app/daft-%C3%A4pp/id${ID}/`,
    `https://apps.apple.com/app/id${ID}`,
    `https://apps.apple.com/us/app/id${ID}`,
    `https://apps.apple.com/us/app/daft-app/id${ID}#reviews`,
    `  https://APPS.APPLE.COM/us/app/daft-app/ID${ID}  `,
    `https://itunes.apple.com/us/app/daft-app/id${ID}?mt=8`,
    `https://itunes.apple.com/app/id${ID}`,
    `itunes.apple.com/lookup?id=${ID}`,
    ID,
    `id${ID}`,
    Number(ID),
  ]) assert.equal(parseAppId(link), ID, String(link));
  assert.equal(parseAppId('123456'), '123456', '6 digits');
  assert.equal(parseAppId('123456789012'), '123456789012', '12 digits');
  for (const bad of [
    `https://apps.apple.com/us/developer/daft-labs/id${ID}`,
    `https://apps.apple.com/us/app/daft-app`,
    `https://apps.apple.com/us/app/daft-app/id12345`,
    `https://apps.apple.com/us/app/daft-app/id1234567890123`,
    `https://evil.com/us/app/daft-app/id${ID}`,
    `https://apps.apple.com.evil.com/us/app/x/id${ID}`,
    `https://user:pw@apps.apple.com/us/app/x/id${ID}`,
    `ftp://apps.apple.com/us/app/x/id${ID}`,
    `https://play.google.com/store/apps/details?id=${ID}`,
    `https://music.apple.com/us/album/x/id${ID}`,
    '12345', '1234567890123', 'id12', '-123456', '12345678.9',
    '', null, undefined, {}, 42, 'x'.repeat(500),
  ]) assert.equal(parseAppId(bad), null, String(bad));
  assert.ok(isAppId(ID));
  assert.ok(!isAppId('../../etc/passwd'));
  assert.ok(!isAppId(1065803457), 'ids are strings');
});

test('lookup mapping: the iTunes result -> the app shape; icons only from mzstatic.com', () => {
  const raw = itunesResult(ID, { name: '  Daft   App ', description: 'Long\ntext', releaseNotes: 'v3' });
  assert.deepEqual(mapResult(raw), {
    id: ID, name: 'Daft App', icon: ICON, developer: 'Daft Labs Inc.', developerId: '284882218', sellerUrl: 'https://daftlabs.example/',
    genre: 'Music', rating: 4.71234, ratings: 125_000, price: 'Free', bundleId: 'com.daftlabs.app', version: '3.2.1',
    url: `https://apps.apple.com/us/app/daft-app/id${ID}?uo=4`, released: '2015-06-30T07:00:00Z', description: 'Long\ntext', releaseNotes: 'v3',
  });
  const small = mapResult(raw, { full: false });
  assert.equal(small.description, undefined);
  assert.equal(small.releaseNotes, undefined);
  // 512 missing -> 100; a foreign host is never used
  const no512 = { ...raw };
  delete no512.artworkUrl512;
  assert.match(mapResult(no512).icon, /AppIcon-100x100bb\.jpg$/);
  assert.equal(mapResult({ ...raw, artworkUrl512: 'https://evil.example/a.jpg', artworkUrl100: 'http://is1-ssl.mzstatic.com/a.jpg', artworkUrl60: null }).icon, null);
  // artistName missing -> sellerName; sellerUrl must be http(s); trackViewUrl must be apps.apple.com
  const odd = mapResult({ ...raw, artistName: '', sellerUrl: 'javascript:alert(1)', trackViewUrl: 'https://evil.example/', averageUserRating: 'x' });
  assert.deepEqual([odd.developer, odd.sellerUrl, odd.url, odd.rating], ['Daft Labs Incorporated', null, `https://apps.apple.com/app/id${ID}`, null]);
  assert.equal(mapResult({ ...raw, trackName: ' ' }), null);
  assert.equal(mapResult({ ...raw, trackId: 'abc' }), null);
  assert.ok(isAppIcon(ICON));
  assert.ok(isAppIcon('https://is5-ssl.mzstatic.com/x.png'));
  assert.ok(!isAppIcon('https://mzstatic.com.evil.com/x.png'));
  assert.ok(!isAppIcon('https://evilmzstatic.com/x.png'));
  // a lookup answer for another id, or a song, is not this app
  assert.equal(parseLookup({ resultCount: 1, results: [itunesResult('2222222222')] }, ID), null);
  assert.equal(parseLookup({ resultCount: 1, results: [{ ...raw, kind: 'song', wrapperType: 'track' }] }, ID), null);
  assert.throws(() => parseLookup({ nope: 1 }, ID), (e) => e instanceof AppStoreError && e.reason === 'appstore_unreachable');
});

test('lookup client: keyless US lookup, GB fallback, not found, unreachable on network / status / junk; browser UA', async () => {
  const f = fakeItunes({ us: new Map([[ID, itunesResult(ID)]]), gb: new Map([[appId('uk only'), itunesResult(appId('uk only'), { name: 'UK Only' })]]) });
  const as = makeAppStore({ fetchImpl: f.fetchImpl });
  const app = await as.lookup(ID);
  assert.equal(app.name, 'Daft App');
  assert.equal(f.calls[0].url, `https://itunes.apple.com/lookup?id=${ID}&entity=software&country=us`);
  assert.match(f.calls[0].init.headers['User-Agent'], /^Mozilla\/5\.0 .*Chrome/);
  assert.ok(f.calls[0].init.signal instanceof AbortSignal, 'with a timeout');
  assert.equal(f.calls.length, 1, 'found in the US: no second call');
  assert.equal((await as.lookup(appId('uk only'))).name, 'UK Only');
  assert.match(f.calls.at(-1).url, /country=gb$/);
  const notFound = (e) => e instanceof AppStoreError && e.reason === 'not_found';
  await assert.rejects(as.lookup(appId('nowhere')), notFound);
  await assert.rejects(as.lookup('12'), notFound);
  const unreachable = (e) => e instanceof AppStoreError && e.reason === 'appstore_unreachable';
  await assert.rejects(makeAppStore({ fetchImpl: async () => { throw new TypeError('fetch failed'); } }).lookup(ID), unreachable);
  await assert.rejects(makeAppStore({ fetchImpl: async () => reply({}, { ok: false, status: 403 }) }).lookup(ID), unreachable);
  await assert.rejects(makeAppStore({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>' }) }).lookup(ID), unreachable);
  await assert.rejects(makeAppStore({ fetchImpl: async () => reply({ errorMessage: 'x' }) }).lookup(ID), unreachable);
  // a timeout is an unreachable App Store, never a "not found"
  const slow = makeAppStore({ fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } });
  await assert.rejects(slow.lookup(ID), unreachable);
});

test('search client: term, software, 12 at most, apps only, no long texts', async () => {
  const f = fakeItunes({ search: [...Array.from({ length: 14 }, (_, i) => itunesResult(appId(`r${i}`), { name: `R${i}` })), { kind: 'song', trackId: 5, trackName: 'x' }] });
  const as = makeAppStore({ fetchImpl: f.fetchImpl });
  const r = await as.search('  daft   punk & co ');
  assert.equal(r.length, 12);
  assert.equal(r[0].name, 'R0');
  assert.equal(r[0].description, undefined);
  assert.equal(f.calls[0].url, 'https://itunes.apple.com/search?term=daft%20punk%20%26%20co&entity=software&limit=12&country=us');
  assert.deepEqual(await as.search('   '), []);
  assert.equal(f.calls.length, 1, 'an empty term asks nobody');
});

test('claim code: SHIPPED- + 6 base32 chars of sha256(appId + wallet + seed hex)', () => {
  const w = wallet('app payout');
  const code = claimCode(ID, w, SEED);
  assert.match(code, /^SHIPPED-[A-Z2-7]{6}$/);
  const want = base32(createHash('sha256').update(`${ID}${w}${SEED}`).digest()).slice(0, 6);
  assert.equal(code, `SHIPPED-${want}`);
  assert.equal(claimCode(ID, w, `0x${SEED.toUpperCase()}`), code, 'the seed is normalized');
  assert.notEqual(claimCode(ID, wallet('other'), SEED), code, 'another wallet, another code');
  assert.notEqual(claimCode(appId('b'), w, SEED), code);
  assert.notEqual(claimCode(ID, w, 'cd'.repeat(32)), code, 'unguessable without the seed');
  assert.throws(() => claimCode(ID, w, 'short'));
  // RFC 4648 vectors
  assert.equal(base32(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.equal(base32(Buffer.from('f')), 'MY');
});

test('code match (description, What\'s New, web pages): case, whitespace, tags, odd dashes; a near miss is no match', () => {
  const code = 'SHIPPED-AB3CD7';
  for (const bio of [
    'Official page. SHIPPED-AB3CD7',
    'shipped-ab3cd7',
    'claim:\n  SHIPPED - AB3CD7  thanks',
    'S H I P P E D-AB3CD7',
    '<meta name="shipped" content="SHIPPED-AB3CD7">',
    'Shipped–ab3cd7',
    '<a href="x">SHIPPED-</a>AB3CD7',
    'SHIPPED-AB3​CD7',
  ]) assert.ok(bioHasCode(bio, code), bio);
  for (const bio of ['SHIPPED-AB3CD8', 'AB3CD7', 'SHIPPED-AB3C', '', null]) assert.ok(!bioHasCode(bio, code), String(bio));
  assert.ok(!bioHasCode('SHIPPED-', 'SHIPPED-'));
  assert.equal(normalizeBio(' a - b\t'), 'A-B');
});

test('wallets: base58, on curve; program addresses and junk are refused', () => {
  assert.ok(isWallet(wallet('x')));
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('creator-vault')], new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'));
  assert.ok(!isWallet(pda.toBase58()), 'a program address cannot sign: no payouts to it');
  assert.ok(!isWallet('not a wallet'));
  assert.ok(!isWallet(wallet('x').slice(0, 20)));
  assert.ok(!isWallet(null));
});

test('fee split: 90% app / 10% burn, always adding up, burn rounded down', () => {
  assert.deepEqual(split(1_000_000_000n), { app: 900_000_000n, burn: 100_000_000n });
  assert.deepEqual(split(10_000_007n), { app: 9_000_007n, burn: 1_000_000n });
  assert.deepEqual(split(9n), { app: 9n, burn: 0n });
  assert.deepEqual(split(0n), { app: 0n, burn: 0n });
  assert.deepEqual(split(-5n), { app: 0n, burn: 0n });
  for (const n of [1n, 99n, 123_456_789n, 10n ** 15n + 3n]) {
    const s = split(n);
    assert.equal(s.app + s.burn, n);
    assert.equal(s.burn, n / 10n);
  }
});

test('distribute plan: rent stays, burn first, app only when claimed and over the minimum, capped by the ledger', () => {
  const coin = { burn_share: '100000000', burn_sent: '0', app_share: '900000000', app_paid: '0', payout_wallet: null };
  assert.deepEqual(planDistribute(coin, 1_000_000_000n, 10_000_000n), { burn: 100_000_000n, payout: 0n }, 'unclaimed: the 90% stays in the vault');
  const claimed = { ...coin, payout_wallet: wallet('a') };
  assert.deepEqual(planDistribute(claimed, 1_000_000_000n, 10_000_000n), { burn: 100_000_000n, payout: 900_000_000n - 890_880n }, 'vault keeps its rent');
  assert.deepEqual(planDistribute(claimed, 5_000_000_000n, 10_000_000n), { burn: 100_000_000n, payout: 900_000_000n }, 'never more than owed');
  assert.deepEqual(planDistribute({ ...claimed, burn_sent: '100000000', app_paid: '895000000' }, 5_000_000n, 10_000_000n), { burn: 0n, payout: 0n }, 'under the minimum: wait');
  assert.deepEqual(planDistribute({ ...claimed, burn_sent: '100000000', app_paid: '895000000' }, 5_000_000n, 1_000_000n), { burn: 0n, payout: 4_109_120n }, 'claim minimum is lower');
  assert.deepEqual(planDistribute(claimed, 800_000n, 1n), { burn: 0n, payout: 0n }, 'under rent');
  assert.deepEqual(planDistribute({ ...coin, burn_share: '500000' }, 1_000_000_000n, 1n), { burn: 0n, payout: 0n }, 'burn under 0.001 SOL waits');
});

test('IPFS (Filebase RPC): Bearer token, multipart file, CID back; the image is the 512 px icon, only from mzstatic.com', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.startsWith('https://is1-ssl.mzstatic.com/')) {
      assert.equal(init.redirect, 'error', 'no redirects away from mzstatic.com');
      return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]).buffer };
    }
    const n = calls.filter((c) => c.url.includes('filebase')).length;
    const cid = n === 1 ? 'bafkreiimageimageimageimageimageimageimageimageimage' : 'bafkreimetametametametametametametametametametameta';
    return { ok: true, status: 200, text: async () => `${JSON.stringify({ Name: 'f', Hash: cid, Size: '6' })}\n` };
  };
  const ipfs = makeIpfs({ token: 'filebase-token-for-tests', fetchImpl });
  const r = await ipfs.uploadCoin({ app: { id: ID, name: 'Daft App', icon: ICON }, symbol: 'DAFT', siteUrl: 'https://useshipped.fun' });
  assert.equal(calls[0].url, ICON);
  assert.equal(r.image, 'https://ipfs.io/ipfs/bafkreiimageimageimageimageimageimageimageimageimage');
  assert.equal(r.uri, 'https://ipfs.io/ipfs/bafkreimetametametametametametametametametametameta');
  const adds = calls.filter((c) => c.url.includes('filebase'));
  assert.equal(adds.length, 2);
  assert.equal(adds[0].url, 'https://rpc.filebase.io/api/v0/add?cid-version=1');
  assert.equal(adds[0].init.headers.Authorization, 'Bearer filebase-token-for-tests');
  assert.ok(adds[0].init.body instanceof FormData);
  const meta = JSON.parse(await adds[1].init.body.get('file').text());
  assert.deepEqual(meta, {
    name: 'Daft App', symbol: 'DAFT',
    description: "Daft App on SHIPPED. The developer claims this coin's fees: useshipped.fun",
    image: r.image, showName: true, createdOn: 'https://useshipped.fun', website: `https://useshipped.fun/a/${ID}`, twitter: '', telegram: '',
  });
  for (const icon of ['http://169.254.169.254/latest', 'http://is1-ssl.mzstatic.com/x.jpg', 'https://mzstatic.com.evil.example/x.jpg', null]) {
    await assert.rejects(ipfs.uploadCoin({ app: { id: ID, name: 'X', icon }, symbol: 'X', siteUrl: 'https://x.y' }), /mzstatic/, String(icon));
  }
  await assert.rejects(makeIpfs({ token: null, fetchImpl }).add(Buffer.from('x'), 'x', 'text/plain'), /not set/);
  const bad = makeIpfs({ token: 't', fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }) });
  await assert.rejects(bad.add(Buffer.from('x'), 'x', 'text/plain'), /status 401/);
  assert.equal(metadataFor({ app: { id: ID, name: 'A' }, symbol: 'A', siteUrl: 'https://s.t', image: 'i' }).website, `https://s.t/a/${ID}`);
});

test('Jupiter market caps: one search per 100 mints, 60 s cache, a failed call is not cached', async () => {
  clearCapCache();
  const urls = [];
  const mints = Array.from({ length: 150 }, (_, i) => wallet(`m${i}`));
  const jup = makeJupiter({ base: 'https://jup.invalid', fetchImpl: async (url) => {
    urls.push(url);
    const q = decodeURIComponent(new URL(url).searchParams.get('query')).split(',');
    return reply(q.map((id, i) => ({ id, mcap: i * 1000, usdPrice: 0.001 })));
  } });
  const caps = await jup.marketCaps(mints, 1000);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].startsWith('https://jup.invalid/tokens/v2/search?query='));
  assert.equal(caps.get(mints[1]).mcap, 1000);
  await jup.marketCaps(mints, 30_000);
  assert.equal(urls.length, 2, 'cached');
  await jup.marketCaps(mints.slice(0, 3), 70_000);
  assert.equal(urls.length, 3, 'expired after 60 s');
  clearCapCache();
  const down = makeJupiter({ fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal((await down.marketCaps([mints[0]], 0)).size, 0);
  assert.equal(await down.quote({ inputMint: 'a', outputMint: 'b', amount: 1n }), null);
});

test('keys: sha256(seed || label) for app vaults, ops and burn; bad seeds and ids refused', () => {
  const k = makeKeys(SEED);
  const seed = seedBytes(SEED);
  assert.equal(k.vault(ID).publicKey.toBase58(), derive(seed, `shipped:app:${ID}`).publicKey.toBase58());
  assert.equal(k.ops().publicKey.toBase58(), derive(seed, 'shipped:ops').publicKey.toBase58());
  assert.equal(k.burn().publicKey.toBase58(), derive(seed, 'shipped:burn').publicKey.toBase58());
  assert.notEqual(k.vault(ID).publicKey.toBase58(), k.vault(appId('x')).publicKey.toBase58());
  assert.throws(() => k.vault('../ops'));
  assert.throws(() => k.vault('12345'), /App Store app id/);
  assert.throws(() => k.vault(Number(ID)));
  assert.equal(makeKeys('ab'.repeat(31)), null);
  assert.equal(makeKeys(undefined), null);
  assert.equal(makeKeys('zz'.repeat(32)), null);
});

test('launch input: ticker 2-10, dev buy 0-5 SOL, user wallet, app link', () => {
  const user = wallet('u');
  const url = `https://apps.apple.com/us/app/daft-app/id${ID}?uo=4`;
  assert.deepEqual(validateLaunch({ url, ticker: '$daft', devBuySol: 1.5, user }), { appId: ID, ticker: 'DAFT', devBuy: 1_500_000_000n, user });
  assert.equal(validateLaunch({ url, ticker: 'DAFT', user }).devBuy, 0n);
  assert.equal(validateLaunch({ url, user }).ticker, null, 'no ticker: made from the app name at launch');
  assert.equal(validateLaunch({ url, ticker: '  ', user }).ticker, null);
  assert.equal(validateLaunch({ url, ticker: 'DAFT', devBuySol: '5', user }).devBuy, 5_000_000_000n);
  assert.equal(validateLaunch({ url, ticker: 'DAFT', devBuySol: '5.000000001', user }).error, 'bad_dev_buy');
  assert.equal(validateLaunch({ url, ticker: 'DAFT', devBuySol: -1, user }).error, 'bad_dev_buy');
  assert.equal(validateLaunch({ url, ticker: 'DAFT', devBuySol: 'abc', user }).error, 'bad_dev_buy');
  assert.equal(validateLaunch({ url, ticker: 'D', user }).error, 'bad_ticker');
  assert.equal(validateLaunch({ url, ticker: 'ABCDEFGHIJK', user }).error, 'bad_ticker');
  assert.equal(validateLaunch({ url, ticker: 'DA FT', user }).error, 'bad_ticker');
  assert.equal(validateLaunch({ url: 'https://open.spotify.com/artist/4Z8W4fKeB5YxbusRsdQVPb', ticker: 'DAFT', user }).error, 'bad_url');
  assert.equal(validateLaunch({ url, ticker: 'DAFT', user: 'nope' }).error, 'bad_user');
  assert.equal(normalizeTicker('ab'), 'AB');
  assert.equal(defaultTicker('Google Maps - Transit & Food'), 'GOOGLEMAPS');
  assert.equal(defaultTicker('ChatGPT'), 'CHATGPT');
  assert.equal(defaultTicker('Pokémon GO'), 'POKEMONGO');
  assert.equal(defaultTicker('X'), null);
  assert.equal(defaultTicker('Duolingo: Learn Languages'), 'DUOLINGO');
  assert.equal(defaultTicker('CapCut: Video & Photo Editor'), 'CAPCUT');
  assert.equal(defaultTicker('Spotify: Music and Podcasts'), 'SPOTIFY');
  assert.equal(defaultTicker('微信'), null);
  assert.equal(defaultTicker('1Password 8'), '1PASSWORD8');
  assert.equal(coinName('  A  very   long app name that goes past thirty-two  '), 'A very long app name that goes p');
  assert.ok(Buffer.byteLength(coinName('ÅÄÖ'.repeat(20))) <= 32);
  assert.equal(solToLamports('0.000000001'), 1n);
  assert.equal(solToLamports(0.1), 100_000_000n);
  assert.equal(solToLamports('1e3'), null);
});

test('config: SITE_URL normalized, SHIPPED_MINT validated, RPC from Helius key; scrub hides secrets', () => {
  const c = loadConfig({ env: { SITE_URL: 'shipped.example/', SHIPPED_MINT: 'nope', HELIUS_API_KEY: 'k-123456' } });
  assert.equal(c.siteUrl, 'https://shipped.example');
  assert.equal(c.shippedMint, null);
  assert.equal(c.rpcUrl, 'https://mainnet.helius-rpc.com/?api-key=k-123456');
  assert.equal(c.spotify, undefined, 'the App Store needs no key');
  assert.equal(loadConfig({ env: {} }).siteUrl, 'https://useshipped.fun');
  assert.equal(loadConfig({ env: { SITE_URL: 'http://plain.example' } }).siteUrl, 'https://useshipped.fun');
  assert.equal(scrub(`failed at ${c.rpcUrl} with ${SEED}`, [SEED]), 'failed at [url] with [redacted]');
});

// ---- the claim proof: where the code may be ---------------------------------------------------

test('claim proof: found in the App Store description first, then What\'s New; no web read needed', async () => {
  const code = claimCode(ID, wallet('dev'), SEED);
  const web = fakeWeb();
  const app = mapResult(itunesResult(ID, { description: `Our app.\n\nSHIPPED claim: ${code}`, releaseNotes: code }));
  assert.deepEqual(await findClaimCode({ app, code, web }), { found: true, where: 'app_store_description' });
  const notes = mapResult(itunesResult(ID, { releaseNotes: `• Fixes\n• ${code.toLowerCase()}` }));
  assert.deepEqual(await findClaimCode({ app: notes, code, web }), { found: true, where: 'app_store_whats_new' });
  assert.equal(web.calls.length, 0);
  // another wallet's code is not this wallet's code
  const other = claimCode(ID, wallet('someone else'), SEED);
  const r = await findClaimCode({ app, code: other, web });
  assert.equal(r.found, false);
});

test('claim proof: the website homepage, then https://{host}/.well-known/shipped.txt; unreadable pages fail closed', async () => {
  const code = claimCode(ID, wallet('dev'), SEED);
  const app = mapResult(itunesResult(ID, { sellerUrl: 'http://www.daftlabs.example/apps/daft?ref=apple' }));
  const WK = 'https://www.daftlabs.example/.well-known/shipped.txt';
  assert.equal(wellKnownUrl(app.sellerUrl), WK, 'always https, on the seller host');
  assert.equal(wellKnownUrl('javascript:x'), null);

  const wk = fakeWeb(new Map([[app.sellerUrl, '<html>nothing</html>'], [WK, `${code}\n`]]));
  assert.deepEqual(await findClaimCode({ app, code, web: wk }), { found: true, where: 'well_known', url: WK });
  assert.deepEqual(wk.calls, [app.sellerUrl, WK]);

  const home = fakeWeb(new Map([[app.sellerUrl, `<footer>claim <b>${code}</b></footer>`]]));
  assert.deepEqual(await findClaimCode({ app, code, web: home }), { found: true, where: 'website', url: app.sellerUrl });
  assert.equal(home.calls.length, 1, 'found on the homepage: .well-known not read');

  const down = fakeWeb(new Map([
    [app.sellerUrl, Object.assign(new Error('blocked: private address'), { reason: 'blocked' })],
    [WK, Object.assign(new Error('x'), { reason: 'unreachable' })],
  ]));
  const r = await findClaimCode({ app, code, web: down });
  assert.equal(r.found, false);
  assert.equal(r.website, 'checked');
  assert.deepEqual(r.checked.map((x) => [x.where, x.status]), [
    ['app_store_description', 'no_code'], ['app_store_whats_new', 'no_code'], ['website', 'blocked'], ['well_known', 'unreachable'],
  ]);

  const noSite = mapResult(itunesResult(ID, { sellerUrl: null }));
  const none = await findClaimCode({ app: noSite, code, web: down });
  assert.deepEqual([none.found, none.website, none.checked.length], [false, 'none', 2]);
});

// ---- the website reader (SSRF guard) ----------------------------------------------------------


const blocked = (e) => e instanceof WebError && e.reason === 'blocked';

test('SSRF guard: private, loopback, link-local, CGNAT, mapped and odd addresses are private; public ones are not', () => {
  for (const ip of [
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '169.254.0.1',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.0.8', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe', '2002:0a00:0001::1', 'ff02::1', '2001:db8::1', 'nonsense', '',
  ]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '17.253.144.10', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2a00:1450:4001:80b::200e']) {
    assert.ok(!isPrivateAddress(ip), ip);
  }
});

test('SSRF guard: URLs refused before anything is sent (127.0.0.1, 10.x, 169.254.x, localhost, ports, schemes)', async () => {
  for (const url of [
    'http://127.0.0.1/', 'http://127.0.0.1:8080/', 'https://10.0.0.5/.well-known/shipped.txt', 'http://169.254.169.254/latest/meta-data/',
    'http://localhost/', 'https://LOCALHOST./', 'http://app.localhost/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0x7f000001/', 'http://2130706433/',
    'http://intranet/', 'http://printer.local/', 'https://example.com:8443/', 'ftp://example.com/', 'file:///etc/passwd', 'https://user:pw@example.com/', 'not a url',
  ]) assert.throws(() => checkUrl(url), blocked, url);
  assert.equal(checkUrl('https://daftlabs.example/x').hostname, 'daftlabs.example');
  assert.equal(checkUrl('http://daftlabs.example:80/').port, '');

  // nothing reaches the transport for a refused URL
  let sent = 0;
  const web = makeWeb({ transport: async () => { sent += 1; return { status: 200, headers: {}, body: Buffer.from('x') }; } });
  for (const url of ['http://127.0.0.1/', 'http://10.1.2.3/', 'http://169.254.169.254/', 'http://localhost/']) await assert.rejects(web.fetchText(url), blocked, url);
  assert.equal(sent, 0);
});

test('SSRF guard: a public-looking name that resolves to a private address is refused at connect time (real http client, fake DNS)', async () => {
  const fakeDns = (map) => (host, opts, cb) => {
    const a = map[host];
    if (!a) return cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
    cb(null, a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };
  const dnsMap = {
    'evil.example': ['10.0.0.7'],
    'meta.example': ['169.254.169.254'],
    'loop.example': ['127.0.0.1'],
    'mixed.example': ['93.184.216.34', '192.168.0.10'],
    'six.example': ['::1'],
  };
  const web = makeWeb({ lookupImpl: fakeDns(dnsMap), timeoutMs: 3000 });
  for (const host of Object.keys(dnsMap)) await assert.rejects(web.fetchText(`http://${host}/`), blocked, host);
  await assert.rejects(web.fetchText('https://nxdomain.example/'), (e) => e instanceof WebError && e.reason === 'unreachable');

  // the lookup itself, both callback shapes
  const lk = guardedLookup(fakeDns({ 'ok.example': ['93.184.216.34'], 'bad.example': ['10.0.0.1'] }));
  await new Promise((done) => lk('ok.example', {}, (err, address, family) => { assert.deepEqual([err, address, family], [null, '93.184.216.34', 4]); done(); }));
  await new Promise((done) => lk('ok.example', { all: true }, (err, list) => { assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]); done(); }));
  await new Promise((done) => lk('bad.example', {}, (err) => { assert.equal(err.code, 'EBLOCKED'); done(); }));
});

test('website reader: at most 3 redirects, each checked again; status, size and text', async () => {
  const pages = {
    'https://a.example/': { status: 301, headers: { location: 'https://b.example/start' } },
    'https://b.example/start': { status: 302, headers: { location: '/next' } },
    'https://b.example/next': { status: 200, headers: {}, body: Buffer.from('hello SHIPPED-ABCDEF') },
    'https://loop.example/0': { status: 302, headers: { location: '/1' } },
    'https://loop.example/1': { status: 302, headers: { location: '/2' } },
    'https://loop.example/2': { status: 302, headers: { location: '/3' } },
    'https://loop.example/3': { status: 302, headers: { location: '/4' } },
    'https://to-private.example/': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
    'https://to-localhost.example/': { status: 307, headers: { location: 'http://localhost:3000/' } },
    'https://gone.example/': { status: 404, headers: {}, body: Buffer.from('no') },
    'https://big.example/': { status: 200, headers: {}, body: Buffer.alloc(2 * 1024 * 1024, 0x61) },
  };
  const seen = [];
  const web = makeWeb({ transport: async (url, opts) => {
    seen.push(url.href);
    assert.equal(typeof opts.lookup, 'function', 'the guarded lookup is handed to the transport');
    const p = pages[url.href];
    if (!p) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return p;
  } });
  const ok = await web.fetchText('https://a.example/');
  assert.deepEqual([ok.url, ok.status, ok.text], ['https://b.example/next', 200, 'hello SHIPPED-ABCDEF']);
  await assert.rejects(web.fetchText('https://loop.example/0'), (e) => e.reason === 'unreachable' && /too many redirects/.test(e.message));
  assert.ok(!seen.includes('https://loop.example/4'), 'the 4th redirect is never followed');
  const before = seen.length;
  await assert.rejects(web.fetchText('https://to-private.example/'), blocked);
  await assert.rejects(web.fetchText('https://to-localhost.example/'), blocked);
  assert.equal(seen.length, before + 2, 'the private targets were never requested');
  await assert.rejects(web.fetchText('https://gone.example/'), (e) => e.reason === 'bad_status');
  await assert.rejects(web.fetchText('https://refused.example/'), (e) => e.reason === 'unreachable');
  assert.equal((await web.fetchText('https://big.example/')).text.length, 1024 * 1024, '1 MB at most');
});

test('website reader transport (node:http against a local server, lookup injected): body cap, no auto-redirect, timeout', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(Buffer.alloc(300_000, 0x62)); return; }
    if (req.url === '/redir') { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); return; }
    if (req.url === '/hang') return; // never answers
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('code: SHIPPED-ABCDEF');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let looked = 0;
  // the test talks to 127.0.0.1 on purpose, so it uses a plain lookup here (the guard is tested above)
  const lookup = (host, opts, cb) => { looked += 1; dns.lookup('127.0.0.1', opts, cb); };
  const at = (path) => new URL(`http://local.test:${port}${path}`);
  try {
    const ok = await nodeTransport(at('/'), { lookup, deadline: Date.now() + 3000, maxBytes: 1024 });
    assert.deepEqual([ok.status, ok.body.toString()], [200, 'code: SHIPPED-ABCDEF']);
    assert.ok(looked >= 1, 'names are resolved through the injected lookup');
    const big = await nodeTransport(at('/big'), { lookup, deadline: Date.now() + 3000, maxBytes: 100_000 });
    assert.equal(big.body.length, 100_000);
    const redir = await nodeTransport(at('/redir'), { lookup, deadline: Date.now() + 3000, maxBytes: 1024 });
    assert.deepEqual([redir.status, redir.headers.location], [302, 'http://169.254.169.254/'], 'a redirect is handed back, not followed');
    await assert.rejects(nodeTransport(at('/hang'), { lookup, deadline: Date.now() + 150, maxBytes: 1024 }), (e) => e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
