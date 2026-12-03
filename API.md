# SHIPPED API

Launch a pump.fun coin for any app on the App Store. The developer claims the fees.

All endpoints answer JSON (`Content-Type: application/json; charset=utf-8`) with
`Access-Control-Allow-Origin: *`. Every answer has `ok: true | false`. Times are **unix seconds**,
SOL amounts are **numbers in SOL** (not lamports), App Store ids are **strings of 6 to 12 digits**.

Base URL: the site itself (`https://shippedpad.fun`). Paths below are relative to it.

---

## Common answers (every endpoint)

| Status | Body | When |
|---|---|---|
| 204 | (empty) | `OPTIONS` (CORS preflight). Headers: `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers: Content-Type, Authorization` |
| 405 | `{ "ok": false, "error": "method_not_allowed", "message": "Use GET." }` | wrong method (`Allow` header set) |
| 503 | `{ "ok": false, "error": "database_not_configured", "message": "DATABASE_URL is not set." }` | endpoints that need the database |
| 503 | `{ "ok": false, "error": "not_configured", "message": "MASTER_SEED is missing or shorter than 32 bytes of hex." }` | launch, claim, crank without the seed |
| 503 | `{ "ok": false, "error": "tables_not_created", "message": "The first crank run creates the tables." }` | the database has no tables yet |
| 502 | `{ "ok": false, "error": "database_unreachable", "message": "Try again in a minute." }` | the database failed |
| 500 | `{ "ok": false, "error": "<thing> is not available right now" }` | anything unexpected (read endpoints) |

### Shared objects

**App** (from Apple's iTunes Search API; `null` where Apple has nothing):

```json
{
  "id": "1065803457",
  "name": "Daft App",
  "icon": "https://is1-ssl.mzstatic.com/image/thumb/.../AppIcon-512x512bb.jpg",
  "developer": "Daft Labs Inc.",
  "developerId": "284882218",
  "sellerUrl": "https://daftlabs.example/",
  "genre": "Music",
  "rating": 4.71234,
  "ratings": 125000,
  "price": "Free",
  "bundleId": "com.daftlabs.app",
  "version": "3.2.1",
  "url": "https://apps.apple.com/us/app/daft-app/id1065803457?uo=4",
  "released": "2015-06-30T07:00:00Z",
  "ticker": "DAFTAPP"
}
```

- `icon`: the 512 px icon (100 px when Apple has no 512), always `https://*.mzstatic.com/...`, or `null`.
- `sellerUrl`: the developer website set in App Store Connect (`http(s)` only), or `null`.
- `rating` / `ratings`: average user rating and rating count (numbers) or `null`.
- `price`: Apple's formatted price, e.g. `"Free"`, `"$4.99"`.
- `ticker`: the suggested ticker (the default at launch), or `null` when the name has fewer than 2 letters/digits.
  Rule: name -> accents dropped -> only `A-Z a-z 0-9` kept -> upper case -> first 10 characters.

**CoinRef** (an app's coin, short): `{ "mint": "<base58>", "ticker": "DAFT", "status": "pending" | "live", "claimed": false }`

**Accepted app inputs** (`url` / `id` / `q` / `appId` / `app`): any of
`https://apps.apple.com/{cc}/app/{slug}/id{digits}` (with or without `https://`, slug, query, `#`),
`https://apps.apple.com/app/id{digits}`, `https://itunes.apple.com/{cc}/app/{slug}/id{digits}`,
`itunes.apple.com/lookup?id={digits}`, `id{digits}`, or the bare 6-12 digit id.

---

## GET /api/app?url=<app link or id>

Also `?id=<id>`. The App Store lookup (US store, then GB), cached 6 hours; when Apple cannot be
reached a stale cached copy is served. Works without a database (then `coin` is `null`).

**200**

```json
{
  "ok": true,
  "...App fields...": "id, name, icon, developer, developerId, sellerUrl, genre, rating, ratings, price, bundleId, version, url, released, ticker",
  "description": "the full App Store description",
  "releaseNotes": "the What's New text of the current version",
  "coin": null
}
```

`coin` is a CoinRef or `null`. Cache: `public, s-maxage=60, stale-while-revalidate=120`.

| Status | error | |
|---|---|---|
| 400 | `bad_url` | not an App Store link/id. `message: "Paste an apps.apple.com/… app link."` |
| 404 | `app_not_found` | neither the US nor the GB store knows the id |
| 502 | `appstore_unreachable` | Apple did not answer (and nothing cached) |

---

## GET /api/search?q=<words | app link | id>

`q`: 1 to 100 characters. Words search the US App Store (software only, at most 12). A link or
id is looked up directly (0 or 1 result).

**200**

```json
{
  "ok": true,
  "q": "daft app",
  "apps": [
    { "...App fields...": "(no description / releaseNotes)", "has_coin": true, "coin": { "mint": "...", "ticker": "DAFT", "status": "live", "claimed": false } },
    { "...App fields...": "...", "has_coin": false, "coin": null }
  ]
}
```

- `has_coin`: `true` / `false`, or `null` when the database is not configured or failed (unknown: never a guessed `false`).
- Cache: `public, s-maxage=60, stale-while-revalidate=300`.

| Status | error | |
|---|---|---|
| 400 | `bad_query` | empty or longer than 100 |
| 502 | `appstore_unreachable` | |

---

## POST /api/launch

Body (JSON):

```json
{ "url": "https://apps.apple.com/us/app/daft-app/id1065803457", "ticker": "DAFT", "devBuySol": 0.25, "user": "<launcher wallet, base58>" }
```

- `url`: any accepted app input.
- `ticker`: optional. 2-10 letters/digits, a leading `$` is dropped, upper-cased. Missing, `null` or
  blank -> the app's default ticker (see App.ticker).
- `devBuySol`: optional, number or decimal string, `0` to `5` (default `0`).
- `user`: the launcher's wallet; pays the fees and the dev buy, receives the dev-buy tokens.

The server: App Store lookup -> 512 px app icon + metadata to IPFS -> fresh mint key ->
pump.fun `create_v2` (+ buy when `devBuySol > 0`) with **creator = the app's vault** and **payer = `user`**.
The transaction is signed by the mint only; the wallet adds the user's signature and sends it.
One coin per app: the app is reserved as `pending` until the blockhash expires.

**200**

```json
{
  "ok": true,
  "tx": "<base64 VersionedTransaction (v0), mint-signed, user signature empty>",
  "mint": "<base58>",
  "app": { "id": "1065803457", "name": "Daft App", "icon": "https://is1-ssl.mzstatic.com/...", "developer": "Daft Labs Inc." },
  "ticker": "DAFT",
  "vault": "<base58: the coin's creator wallet>",
  "dev_buy_sol": 0.25,
  "dev_buy_tokens": "8523487000000",
  "metadata_uri": "https://ipfs.io/ipfs/<cid>",
  "last_valid_block_height": 312345678
}
```

`app.name` is the on-chain name (at most 32 bytes). `dev_buy_tokens` is a raw-units string (6 decimals).

| Status | error | |
|---|---|---|
| 400 | `bad_body` | not JSON |
| 400 | `bad_url` | |
| 400 | `bad_ticker` | given ticker invalid, or none given and the app name gives no usable ticker |
| 400 | `bad_dev_buy` | not 0-5 SOL |
| 400 | `bad_user` | not a wallet |
| 503 | `not_configured` | seed missing, or `message: "FILEBASE_IPFS_TOKEN is not set."` |
| 404 | `app_not_found` | |
| 409 | `app_has_coin` | + `coin: { mint, ticker, status }`; `status: "pending"` means a launch is in flight |
| 422 | `app_has_no_icon` / `app_has_no_name` | |
| 502 | `appstore_unreachable` / `ipfs_unavailable` / `rpc_unreachable` | try again |
| 500 | `launch_failed` | |

All error bodies: `{ "ok": false, "error": "...", "message": "..." }`.

## POST /api/launch/confirm

Body: `{ "sig": "<base58 signature of the sent launch transaction>" }`. Optional: the crank also
turns landed launches live by itself.

**200** one of:

```json
{ "ok": true,  "status": "live",    "mint": "<base58>", "app": "1065803457" }
{ "ok": true,  "status": "live",    "mint": "<base58>" }
{ "ok": false, "status": "pending", "message": "Not on chain yet. The crank also picks it up by itself." }
{ "ok": false, "status": "pending", "mint": "<base58>" }
{ "ok": false, "status": "failed",  "mint": "<base58>", "message": "The launch transaction failed on chain." }
{ "ok": false, "status": "unknown", "message": "That transaction is not a SHIPPED launch." }
```

(The second form: confirmed again after it is already live.)

| Status | error | |
|---|---|---|
| 400 | `bad_sig` | |
| 502 | `rpc_unreachable` | |

---

## GET /api/board?sort=mcap|new|fees&limit=50

Live coins only. `sort` defaults to `mcap` (unknown values -> `mcap`); `limit` 1-100, default 50.
Market caps come from Jupiter (60 s cache); `mcap`/`price_usd` are `null` when unknown.

**200**

```json
{
  "ok": true,
  "sort": "mcap",
  "coins": [
    {
      "app_id": "1065803457",
      "app_name": "Daft App",
      "developer": "Daft Labs Inc.",
      "app_image": "https://ipfs.io/ipfs/<cid of the icon>",
      "ticker": "DAFT",
      "mint": "<base58>",
      "status": "live",
      "mcap": 50000,
      "price_usd": 0.00005,
      "fees_total_sol": 1.0,
      "app_share_sol": 0.9,
      "claimed": false,
      "created_at": 1764720000
    }
  ]
}
```

`fees_total_sol`: all creator fees collected; `app_share_sol`: the developer's 90% of it.
Cache: `public, s-maxage=30, stale-while-revalidate=60`.

---

## GET /api/coin?mint=<mint> | ?app=<app link or id>

**200**

```json
{
  "ok": true,
  "coin": {
    "...board coin fields...": "app_id, app_name, developer, app_image, ticker, mint, status, mcap, price_usd, fees_total_sol, app_share_sol, claimed, created_at",
    "vault": "<base58>",
    "launcher": "<base58>",
    "metadata_uri": "https://ipfs.io/ipfs/<cid>",
    "dev_buy_sol": 0.25,
    "create_sig": "<base58 or null>",
    "live_at": 1764720030,
    "payout_wallet": null,
    "claimed_at": null,
    "app_paid_sol": 0,
    "app_owed_sol": 0.9,
    "burn_share_sol": 0.1,
    "burn_sent_sol": 0.1,
    "vault_rent_sol": 0.00089088,
    "pump_url": "https://pump.fun/coin/<mint>"
  },
  "fees":    [ { "sig": "...", "collected_sol": 1, "app_sol": 0.9, "burn_sol": 0.1, "at": 1764720600, "solscan": "https://solscan.io/tx/..." } ],
  "payouts": [ { "sig": "...", "wallet": "<base58>", "sol": 0.89910912, "reason": "claim" | "forward", "at": 1764720700, "solscan": "https://solscan.io/tx/..." } ]
}
```

Newest first, 100 rows each. `status` may be `pending` here (not on the board).
`app_owed_sol`: the developer's share not yet paid (the vault always keeps `vault_rent_sol`).
Cache: `public, s-maxage=20, stale-while-revalidate=40`.

| Status | error | |
|---|---|---|
| 400 | `bad_query` | neither a valid `mint` nor an app |
| 404 | `no_coin` | |

---

## GET /api/stats

**200**

```json
{
  "ok": true,
  "coins": 12,
  "fees_total_sol": 34.5,
  "paid_to_apps_sol": 20.1,
  "burned_shipped": 1234567.89,
  "claimed_apps": 4,
  "shipped_mint": "<base58 or null>",
  "last_crank": 1764720660
}
```

`paid_to_apps_sol`: SOL paid out to developers. `burned_shipped`: $SHIPPED burned (UI units, 6 decimals).
`last_crank`: unix seconds or `null`. Cache: `public, s-maxage=20, stale-while-revalidate=40`.

---

## Claiming (the developer)

The claim code names the wallet:
`code = "SHIPPED-" + first 6 base32 chars (A-Z, 2-7) of sha256(appId + wallet + seed hex)`.
A new payout wallet needs a new code. The developer puts the code in **any one** of these places;
`/check` looks in this order and the first hit wins:

| `place` | where | notes |
|---|---|---|
| `app_store_description` | the app's App Store description | read fresh from Apple; Apple caches for a few hours |
| `app_store_whats_new` | "What's New in This Version" | goes live with the next approved version |
| `website` | anywhere in the HTML of `sellerUrl` (the Developer Website set in App Store Connect) | text or inside a tag attribute, e.g. `<meta name="shipped" content="SHIPPED-AB3CD7">` |
| `well_known` | `https://{sellerUrl host}/.well-known/shipped.txt` | plain text containing the code |

Matching ignores case, whitespace and HTML tags, and accepts any dash-like character for `-`.
The website places exist only when the App Store lists a `sellerUrl`. Website reads: http/https,
default ports only, no private/loopback/link-local addresses (checked at connect time and after each
redirect), at most 3 redirects, 8 s, first 1 MB. A page that cannot be read counts as "no code there".

### POST /api/claim/code

Body: `{ "url": "<app link or id>", "wallet": "<payout wallet>" }` (`appId` may replace `url`).
Needs the seed and the database. Apple is asked best effort (cached); the code itself never depends on it.

**200**

```json
{
  "ok": true,
  "appId": "1065803457",
  "wallet": "<base58>",
  "code": "SHIPPED-AB3CD7",
  "app": { "id": "1065803457", "name": "Daft App", "developer": "Daft Labs Inc.", "sellerUrl": "https://daftlabs.example/" },
  "website": "listed",
  "where": [
    { "place": "app_store_description", "url": null, "how": "App Store Connect -> your app -> the version's Description. Apple can take a few hours to show the change." },
    { "place": "app_store_whats_new", "url": null, "how": "App Store Connect -> your app -> What's New in This Version (goes live with the next approved version)." },
    { "place": "website", "url": "https://daftlabs.example/", "how": "Anywhere in the HTML of your Developer Website (the one set in App Store Connect)." },
    { "place": "well_known", "url": "https://daftlabs.example/.well-known/shipped.txt", "how": "A plain text file at this address that contains the code." }
  ],
  "coin": { "mint": "<base58>", "ticker": "DAFT", "status": "live", "claimed": false }
}
```

- `website`: `"listed"` (the 4 places), `"none"` (the app lists no website: only the 2 App Store places
  are in `where`), `"unknown"` (Apple could not be read now: `app` is `null`, `where` has the 2 App Store places).
- `coin`: the app's coin or `null` (a code can be made before the coin exists).

### POST /api/claim/check

Body: same as `/code`. Reads the App Store **fresh** (never the cache), then the places in order.

**200, claimed:**

```json
{
  "ok": true,
  "claimed": true,
  "appId": "1065803457",
  "wallet": "<base58>",
  "found_in": "app_store_description" | "app_store_whats_new" | "website" | "well_known",
  "found_url": "https://daftlabs.example/.well-known/shipped.txt" | null,
  "payout": { "sig": "<base58 or null>", "sol": 0.89910912, "status": "confirmed" | "pending" | "failed" | "expired", "note": null }
}
```

`payout`: what was paid right away. When nothing was sent: `{ "sig": null, "sol": 0, "note": "<why>" }`
(e.g. `"nothing to pay yet: fees are paid out as they come in"`, `"the crank is running; it pays out within 30 minutes"`).

**200, already this wallet:** `{ "ok": true, "claimed": true, "already": true, "appId": "...", "wallet": "..." }`

**200, code not found:**

```json
{
  "ok": false,
  "reason": "code_not_found",
  "code": "SHIPPED-AB3CD7",
  "website": "checked" | "none",
  "checked": [
    { "where": "app_store_description", "status": "no_code" },
    { "where": "app_store_whats_new", "status": "no_code" },
    { "where": "website", "status": "no_code" | "blocked" | "unreachable" | "bad_status", "url": "https://daftlabs.example/" },
    { "where": "well_known", "status": "no_code" | "blocked" | "unreachable" | "bad_status", "url": "https://daftlabs.example/.well-known/shipped.txt" }
  ],
  "where": [ "...same list as /code..." ],
  "message": "SHIPPED-AB3CD7 was not found. Put it in ..."
}
```

With `website: "none"` the `checked` list has only the two App Store entries and the message says
the app lists no developer website on the App Store.

**200, App Store unreachable (queued for a manual check, nothing set):**

```json
{ "ok": false, "reason": "appstore_unreachable", "queued": true, "review_id": "17", "message": "The App Store could not be read right now. Your claim is queued for a manual check." }
```

| Status | body | |
|---|---|---|
| 400 | `error: "bad_body"` | not JSON |
| 400 | `error: "bad_app"` | |
| 400 | `error: "bad_wallet"` | not an ed25519 wallet (program addresses refused) |
| 404 | `error: "no_coin"` | the app has no live coin (check only) |
| 404 | `error: "app_not_found", reason: "app_not_found"` | Apple no longer knows the app (check only) |
| 409 | `reason: "coin_not_live"` | |
| 404 | `error: "unknown_action"` | `/api/claim/<other>` |

### POST /api/claim/approve (admin)

Header `Authorization: Bearer <CRON_SECRET>`. Body `{}` -> `{ "ok": true, "open": [ { "id": "17", "app_id": "...", "wallet": "...", "reason": "appstore_unreachable", "status": "pending", "created_at": "1764720000" } ] }`;
`{ "id": "17" }` -> `{ "ok": true, "id": "17", "status": "approved", "appId": "...", "wallet": "...", "payout": { ... } | null }`;
`{ "id": "17", "reject": true }` -> `{ "ok": true, "id": "17", "status": "rejected" }`.
Errors: 401 `unauthorized`, 400 `bad_id`, 404 `no_open_claim`, 404 `no_coin`.

---

## POST /api/crank (cron)

Header `Authorization: Bearer <CRON_SECRET>`. Runs every 30 minutes at :21 and :51 (GitHub Action
`.github/workflows/crank.yml`): settle earlier transactions, turn landed launches live, collect each
app vault's creator fees (90% credited to the developer, 10% to the burn wallet), pay claimed
developers, burn wallet buys and burns $SHIPPED. One run at a time (lease).

**200** `{ "ok": true, "run": "...", "at": 1764720660, "ops": "<ops wallet>", "burn_wallet": "<burn wallet>", "reconciled": {...}, "launches": {...}, "collect": [...], "distribute": [...], "burn": {...}, "signatures": [...], "notes": [...]?, "took_ms": 1234 }`
or `{ "ok": true, "did": "nothing", "busy": true, "note": "another run holds the lease" }`.
Errors: 401 `unauthorized`, 503 `not_configured` / `database_not_configured`, 500 `{ "ok": false, ... }`.

---

## Page routes (vercel.json)

`/a/:id` and `/claim` serve `index.html`. `/a/<app id>` is the coin page link written into each
coin's metadata (`website`). `/api/launch/confirm` and `/api/claim/:action` are rewrites.

## Coin metadata (IPFS)

```json
{ "name": "Daft App", "symbol": "DAFT", "description": "Daft App on SHIPPED. The developer claims this coin's fees: shippedpad.fun",
  "image": "https://ipfs.io/ipfs/<cid of the 512 px app icon>", "showName": true, "createdOn": "https://shippedpad.fun",
  "website": "https://shippedpad.fun/a/1065803457", "twitter": "", "telegram": "" }
```

## Environment variables (Vercel)

| Name | Needed for | |
|---|---|---|
| `MASTER_SEED` | launch, claim, crank | hex, at least 32 bytes. Derives every wallet: vault = `sha256(seed ‖ "shipped:app:<id>")`, ops = `"shipped:ops"`, burn = `"shipped:burn"`. Also salts claim codes. Never change it after the first launch. |
| `DATABASE_URL` | everything but `/api/app` and `/api/search` | Neon Postgres URL. Tables (`shipped_*`) are created by the first crank or launch. |
| `CRON_SECRET` | crank, claim approve | the GitHub Action secret of the same name must match |
| `FILEBASE_IPFS_TOKEN` | launch | Filebase IPFS RPC token |
| `HELIUS_API_KEY` or `RPC_URL` | launch, claim, crank | Solana RPC (default: a public node) |
| `SHIPPED_MINT` | crank burn step | the $SHIPPED mint; until set the burn wallet keeps its SOL |
| `SITE_URL` | metadata links | default `https://shippedpad.fun` |

The App Store needs no key. The ops wallet (shown by `/api/crank`) needs at least 0.003 SOL to pay for collects and payouts.
