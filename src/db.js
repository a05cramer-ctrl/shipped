// The database. One Postgres statement per call (the Neon HTTP driver runs exactly one), so
// every state change that must be all-or-nothing is written as ONE statement with CTEs.
// Money is numeric in the tables and a decimal string everywhere it leaves this module.
// `exec` is { query(text, params) -> rows[] }: Neon in production (src/neon.js), PGlite in tests.
//
// A transaction (shipped_txs) is written with its signature BEFORE it is sent (state 'sent') and
// gets exactly one verdict later: confirmed | failed | expired. What a confirmed transaction
// means (fees credited 90/10, burn share moved, app paid, tokens burned) is applied in the
// same statement that flips its state, so a verdict that arrives twice changes nothing.
// At most ONE transaction per app vault (and one for the burn wallet) is ever in the air.

export const SCHEMA_VERSION = '1';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS shipped_meta (k text PRIMARY KEY, v text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS shipped_lease (id int PRIMARY KEY, holder text NOT NULL, until bigint NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS shipped_coins (
     app_id text PRIMARY KEY, mint text NOT NULL UNIQUE, ticker text NOT NULL, name text NOT NULL, developer text,
     image text, uri text, vault text NOT NULL, launcher text NOT NULL, dev_buy numeric NOT NULL DEFAULT 0,
     status text NOT NULL DEFAULT 'pending', last_valid bigint NOT NULL, create_sig text,
     created_at bigint NOT NULL, live_at bigint, checked_at bigint NOT NULL DEFAULT 0,
     payout_wallet text, claimed_at bigint,
     fees_total numeric NOT NULL DEFAULT 0, app_share numeric NOT NULL DEFAULT 0, burn_share numeric NOT NULL DEFAULT 0,
     burn_sent numeric NOT NULL DEFAULT 0, app_paid numeric NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS shipped_coins_status ON shipped_coins (status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS shipped_txs (
     id bigserial PRIMARY KEY, kind text NOT NULL, app_id text, run text,
     sig text NOT NULL UNIQUE, raw text NOT NULL, last_valid bigint NOT NULL,
     state text NOT NULL DEFAULT 'sent', lamports numeric, meta text NOT NULL DEFAULT '{}',
     created_at bigint NOT NULL, updated_at bigint NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS shipped_txs_sent ON shipped_txs (state, id)`,
  `CREATE TABLE IF NOT EXISTS shipped_fees (
     id bigserial PRIMARY KEY, app_id text NOT NULL, sig text NOT NULL UNIQUE,
     collected numeric NOT NULL, app_share numeric NOT NULL, burn_share numeric NOT NULL, at bigint NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS shipped_fees_app ON shipped_fees (app_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS shipped_payouts (
     id bigserial PRIMARY KEY, app_id text NOT NULL, wallet text NOT NULL, lamports numeric NOT NULL,
     sig text NOT NULL UNIQUE, reason text NOT NULL, at bigint NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS shipped_payouts_app ON shipped_payouts (app_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS shipped_burns (
     id bigserial PRIMARY KEY, kind text NOT NULL, sig text NOT NULL UNIQUE,
     lamports numeric NOT NULL DEFAULT 0, tokens numeric NOT NULL DEFAULT 0, at bigint NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS shipped_claims (
     id bigserial PRIMARY KEY, app_id text NOT NULL, wallet text NOT NULL, reason text NOT NULL,
     status text NOT NULL DEFAULT 'pending', created_at bigint NOT NULL, decided_at bigint)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shipped_claims_open ON shipped_claims (app_id, wallet) WHERE status = 'pending'`,
  `CREATE TABLE IF NOT EXISTS shipped_profiles (app_id text PRIMARY KEY, data text NOT NULL, fetched_at bigint NOT NULL)`,
];

const COIN_COLS = (t = 'shipped_coins') => `${t}.app_id, ${t}.mint, ${t}.ticker, ${t}.name, ${t}.developer, ${t}.image, ${t}.uri, ${t}.vault,
  ${t}.launcher, ${t}.dev_buy::text AS dev_buy, ${t}.status, ${t}.last_valid::text AS last_valid, ${t}.create_sig,
  ${t}.created_at::text AS created_at, ${t}.live_at::text AS live_at, ${t}.checked_at::text AS checked_at,
  ${t}.payout_wallet, ${t}.claimed_at::text AS claimed_at,
  ${t}.fees_total::text AS fees_total, ${t}.app_share::text AS app_share, ${t}.burn_share::text AS burn_share,
  ${t}.burn_sent::text AS burn_sent, ${t}.app_paid::text AS app_paid`;

const TX_COLS = `id::text AS id, kind, app_id, run, sig, raw, last_valid::text AS last_valid, state,
  lamports::text AS lamports, meta`;

const s = (v) => (v === null || v === undefined ? null : String(v));

export const isMissingTable = (err) => {
  const code = err && (err.code || (err.cause && err.cause.code));
  return code === '42P01' || /relation .* does not exist/i.test(String((err && err.message) || ''));
};

export function makeStore(exec) {
  const q = (text, params = []) => exec.query(text, params);
  const one = async (text, params) => (await q(text, params))[0] || null;
  const C = COIN_COLS();

  return {
    // ---- schema, meta, lease ------------------------------------------------------------
    async ensureSchema() {
      try {
        const row = await one(`SELECT v FROM shipped_meta WHERE k = 'schema'`);
        if (row && row.v === SCHEMA_VERSION) return false;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }
      for (const statement of SCHEMA) await q(statement);
      await this.setMeta('schema', SCHEMA_VERSION);
      return true;
    },
    async getMeta(k) {
      const row = await one(`SELECT v FROM shipped_meta WHERE k = $1`, [k]);
      return row ? row.v : null;
    },
    setMeta(k, v) {
      return q(`INSERT INTO shipped_meta (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [k, String(v)]);
    },
    /** One mover at a time (crank, or a claim paying out). The lease expires by itself. */
    async acquireLease(holder, now, ttl) {
      const row = await one(
        `INSERT INTO shipped_lease (id, holder, until) VALUES (1, $1, $2::bigint)
         ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
         WHERE shipped_lease.until <= $3::bigint OR shipped_lease.holder = EXCLUDED.holder
         RETURNING holder`,
        [holder, now + ttl, now],
      );
      return !!row;
    },
    releaseLease(holder) {
      return q(`UPDATE shipped_lease SET until = 0 WHERE id = 1 AND holder = $1`, [holder]);
    },

    // ---- coins --------------------------------------------------------------------------
    getCoin(appId) {
      return one(`SELECT ${C} FROM shipped_coins WHERE app_id = $1`, [appId]);
    },
    /** The coins of several apps at once (search results). */
    coinsByApps(appIds) {
      if (!appIds.length) return Promise.resolve([]);
      return q(`SELECT ${C} FROM shipped_coins WHERE app_id = ANY($1::text[])`, [appIds]);
    },
    coinByMint(mint) {
      return one(`SELECT ${C} FROM shipped_coins WHERE mint = $1`, [mint]);
    },
    /**
     * Reserves the app for a launch (status 'pending'). An existing row is only replaced
     * when it is a pending launch whose blockhash expired before `height` (finalized): that
     * transaction can never land. Returns the row, or null (the app already has a coin).
     */
    reserveLaunch({ appId, mint, ticker, name, developer = null, image, uri, vault, launcher, devBuy, lastValid, height, now }) {
      return one(
        `INSERT INTO shipped_coins (app_id, mint, ticker, name, image, uri, vault, launcher, dev_buy, status, last_valid, created_at, developer)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, 'pending', $10::bigint, $12::bigint, $13)
         ON CONFLICT (app_id) DO UPDATE SET mint = EXCLUDED.mint, ticker = EXCLUDED.ticker, name = EXCLUDED.name, developer = EXCLUDED.developer,
           image = EXCLUDED.image, uri = EXCLUDED.uri, launcher = EXCLUDED.launcher, dev_buy = EXCLUDED.dev_buy,
           last_valid = EXCLUDED.last_valid, created_at = EXCLUDED.created_at
         WHERE shipped_coins.status = 'pending' AND shipped_coins.last_valid < $11::bigint
         RETURNING ${C}`,
        [appId, mint, ticker, name, image, uri, vault, launcher, s(devBuy), s(lastValid), s(height), now, developer],
      );
    },
    /** pending -> live, once. The create signature is remembered when we know it. */
    markLive({ mint, sig = null, now }) {
      return one(
        `UPDATE shipped_coins SET status = 'live', live_at = $3::bigint, create_sig = COALESCE(create_sig, $2)
         WHERE mint = $1 AND status = 'pending' RETURNING ${C}`,
        [mint, sig, now],
      );
    },
    /** A pending launch whose blockhash expired before `height` and whose mint never appeared. */
    dropPending({ mint, height }) {
      return one(`DELETE FROM shipped_coins WHERE mint = $1 AND status = 'pending' AND last_valid < $2::bigint RETURNING app_id`, [mint, s(height)]);
    },
    pendingCoins() {
      return q(`SELECT ${C} FROM shipped_coins WHERE status = 'pending' ORDER BY shipped_coins.created_at ASC LIMIT 200`);
    },
    pendingByMints(mints) {
      return q(`SELECT ${C} FROM shipped_coins WHERE status = 'pending' AND mint = ANY($1::text[])`, [mints]);
    },
    /** Live coins, the ones looked at longest ago first (the crank's order). */
    crankCoins(limit = 500) {
      return q(`SELECT ${C} FROM shipped_coins WHERE status = 'live' ORDER BY shipped_coins.checked_at ASC, shipped_coins.created_at ASC LIMIT $1::int`, [limit]);
    },
    /** Live coins whose vault owes the burn wallet, or a claimed app, at least the minimum. */
    owingCoins({ burnMin, payoutMin, limit = 200 }) {
      return q(
        `SELECT ${C} FROM shipped_coins WHERE status = 'live'
           AND (burn_share - burn_sent >= $1::numeric OR (payout_wallet IS NOT NULL AND app_share - app_paid >= $2::numeric))
         ORDER BY shipped_coins.checked_at ASC LIMIT $3::int`,
        [s(burnMin), s(payoutMin), limit],
      );
    },
    touchCoin(appId, now) {
      return q(`UPDATE shipped_coins SET checked_at = $2::bigint WHERE app_id = $1`, [appId, now]);
    },
    /** The claimed payout wallet. Only a live coin can be claimed. */
    setPayoutWallet({ appId, wallet, now }) {
      return one(
        `UPDATE shipped_coins SET payout_wallet = $2, claimed_at = COALESCE(claimed_at, $3::bigint)
         WHERE app_id = $1 AND status = 'live' RETURNING ${C}`,
        [appId, wallet, now],
      );
    },

    // ---- transactions: the signature is stored BEFORE anything is sent -------------------
    sentTxs() {
      return q(`SELECT ${TX_COLS} FROM shipped_txs WHERE state = 'sent' ORDER BY shipped_txs.id ASC`);
    },
    getTx(id) {
      return one(`SELECT ${TX_COLS} FROM shipped_txs WHERE id = $1::bigint`, [s(id)]);
    },
    /**
     * Written only while nothing else of the same wallet is in the air (app vault, or the
     * burn wallet when appId is null). Returns the stored row, or null (then nothing may be sent).
     */
    beginTx({ kind, appId = null, run = null, sig, raw, lastValid, lamports = null, meta = {}, now }) {
      return one(
        `INSERT INTO shipped_txs (kind, app_id, run, sig, raw, last_valid, state, lamports, meta, created_at, updated_at)
         SELECT $1, $2::text, $3, $4, $5, $6::bigint, 'sent', $7::numeric, $8, $9::bigint, $9::bigint
         WHERE NOT EXISTS (SELECT 1 FROM shipped_txs t WHERE t.state = 'sent' AND t.app_id IS NOT DISTINCT FROM $2::text)
         RETURNING ${TX_COLS}`,
        [kind, appId, run, sig, raw, s(lastValid), s(lamports), JSON.stringify(meta), now],
      );
    },
    /**
     * A distribute out of a vault: `burn` lamports to the burn wallet and `payout` lamports to
     * the app's payout wallet. Written only when nothing of the vault is in the air, both
     * amounts are at most what is still owed, and `wallet` is still the claimed wallet.
     */
    beginDistribute({ appId, run = null, sig, raw, lastValid, burn, payout, wallet, reason, now }) {
      return one(
        `INSERT INTO shipped_txs (kind, app_id, run, sig, raw, last_valid, state, lamports, meta, created_at, updated_at)
         SELECT 'distribute', $1, $2, $3, $4, $5::bigint, 'sent', $6::numeric + $7::numeric, $8, $9::bigint, $9::bigint
         WHERE NOT EXISTS (SELECT 1 FROM shipped_txs t WHERE t.state = 'sent' AND t.app_id = $1)
           AND EXISTS (SELECT 1 FROM shipped_coins c WHERE c.app_id = $1 AND c.status = 'live'
                         AND c.burn_share - c.burn_sent >= $6::numeric
                         AND c.app_share - c.app_paid >= $7::numeric
                         AND ($7::numeric = 0 OR c.payout_wallet = $10))
         RETURNING ${TX_COLS}`,
        [appId, run, sig, raw, s(lastValid), s(burn), s(payout), JSON.stringify({ burn: s(burn), payout: s(payout), wallet, reason }), now, wallet],
      );
    },
    setTxState(id, state, now) {
      return q(`UPDATE shipped_txs SET state = $2, updated_at = $3::bigint WHERE id = $1::bigint AND state = 'sent'`, [s(id), state, now]);
    },
    /** A collect landed: what the vault gained is credited 90% app / 10% burn. Once. */
    async collectConfirmed({ txId, collected, app, burn, now }) {
      const row = await one(
        `WITH t AS (UPDATE shipped_txs SET state = 'confirmed', updated_at = $2::bigint, lamports = $3::numeric
                    WHERE id = $1::bigint AND state = 'sent' AND kind = 'collect' RETURNING app_id, sig),
         f AS (INSERT INTO shipped_fees (app_id, sig, collected, app_share, burn_share, at)
               SELECT t.app_id, t.sig, $3::numeric, $4::numeric, $5::numeric, $2::bigint FROM t WHERE $3::numeric > 0
               ON CONFLICT (sig) DO NOTHING RETURNING app_id),
         u AS (UPDATE shipped_coins c SET fees_total = c.fees_total + $3::numeric, app_share = c.app_share + $4::numeric,
                      burn_share = c.burn_share + $5::numeric
               FROM f WHERE c.app_id = f.app_id RETURNING c.app_id)
         SELECT (SELECT count(*) FROM t)::int AS flipped, (SELECT count(*) FROM u)::int AS credited`,
        [s(txId), now, s(collected), s(app), s(burn)],
      );
      return row;
    },
    /** A distribute landed: the burn share is sent, the app is paid (and the payout written). Once. */
    async distributeConfirmed({ txId, now }) {
      const row = await one(
        `WITH t AS (UPDATE shipped_txs SET state = 'confirmed', updated_at = $2::bigint
                    WHERE id = $1::bigint AND state = 'sent' AND kind = 'distribute' RETURNING app_id, sig, meta),
         m AS (SELECT t.app_id, t.sig, (t.meta::jsonb->>'burn')::numeric AS burn, (t.meta::jsonb->>'payout')::numeric AS payout,
                      t.meta::jsonb->>'wallet' AS wallet, COALESCE(t.meta::jsonb->>'reason', 'forward') AS reason FROM t),
         u AS (UPDATE shipped_coins c SET burn_sent = c.burn_sent + m.burn, app_paid = c.app_paid + m.payout
               FROM m WHERE c.app_id = m.app_id RETURNING c.app_id),
         p AS (INSERT INTO shipped_payouts (app_id, wallet, lamports, sig, reason, at)
               SELECT m.app_id, m.wallet, m.payout, m.sig, m.reason, $2::bigint FROM m WHERE m.payout > 0
               ON CONFLICT (sig) DO NOTHING RETURNING id)
         SELECT (SELECT count(*) FROM u)::int AS n, (SELECT count(*) FROM p)::int AS payouts`,
        [s(txId), now],
      );
      return row;
    },
    /** The burn wallet's swap or SPL burn landed. Once. */
    async burnConfirmed({ txId, lamports = 0n, tokens = 0n, now }) {
      const row = await one(
        `WITH t AS (UPDATE shipped_txs SET state = 'confirmed', updated_at = $2::bigint
                    WHERE id = $1::bigint AND state = 'sent' AND kind IN ('swap', 'burn') RETURNING kind, sig),
         b AS (INSERT INTO shipped_burns (kind, sig, lamports, tokens, at)
               SELECT t.kind, t.sig, $3::numeric, $4::numeric, $2::bigint FROM t ON CONFLICT (sig) DO NOTHING RETURNING id)
         SELECT (SELECT count(*) FROM b)::int AS n`,
        [s(txId), now, s(lamports), s(tokens)],
      );
      return row.n;
    },

    // ---- claims -----------------------------------------------------------------------------
    /** A claim that could not be checked automatically (the App Store unreachable). One open row per pair. */
    queueClaim({ appId, wallet, reason, now }) {
      return one(
        `INSERT INTO shipped_claims (app_id, wallet, reason, created_at) VALUES ($1, $2, $3, $4::bigint)
         ON CONFLICT (app_id, wallet) WHERE status = 'pending' DO UPDATE SET reason = EXCLUDED.reason
         RETURNING id::text AS id, app_id, wallet, reason, status, created_at::text AS created_at`,
        [appId, wallet, reason, now],
      );
    },
    openClaims(limit = 100) {
      return q(
        `SELECT id::text AS id, app_id, wallet, reason, status, created_at::text AS created_at FROM shipped_claims
         WHERE status = 'pending' ORDER BY shipped_claims.id ASC LIMIT $1::int`,
        [limit],
      );
    },
    getClaim(id) {
      return one(`SELECT id::text AS id, app_id, wallet, reason, status FROM shipped_claims WHERE id = $1::bigint`, [s(id)]);
    },
    decideClaim({ id, status, now }) {
      return one(
        `UPDATE shipped_claims SET status = $2, decided_at = $3::bigint WHERE id = $1::bigint AND status = 'pending'
         RETURNING id::text AS id, app_id, wallet, status`,
        [s(id), status, now],
      );
    },
    /** Every other open claim of that app is settled by a successful one. */
    closeClaims({ appId, now }) {
      return q(`UPDATE shipped_claims SET status = 'superseded', decided_at = $2::bigint WHERE app_id = $1 AND status = 'pending'`, [appId, now]);
    },

    // ---- the profile cache --------------------------------------------------------------------
    async getProfile(appId) {
      const row = await one(`SELECT data, fetched_at::text AS fetched_at FROM shipped_profiles WHERE app_id = $1`, [appId]);
      if (!row) return null;
      try {
        return { data: JSON.parse(row.data), fetchedAt: Number(row.fetched_at) };
      } catch {
        return null;
      }
    },
    putProfile(appId, data, now) {
      return q(
        `INSERT INTO shipped_profiles (app_id, data, fetched_at) VALUES ($1, $2, $3::bigint)
         ON CONFLICT (app_id) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at`,
        [appId, JSON.stringify(data), now],
      );
    },

    // ---- reads for the site -----------------------------------------------------------------
    /** Live coins for the board. sort: new | fees (mcap is sorted by the handler). */
    board(sort, limit) {
      const order = sort === 'fees' ? 'shipped_coins.fees_total DESC, shipped_coins.created_at DESC' : 'shipped_coins.created_at DESC';
      return q(`SELECT ${C} FROM shipped_coins WHERE status = 'live' ORDER BY ${order} LIMIT $1::int`, [limit]);
    },
    fees(appId, limit) {
      return q(
        `SELECT sig, collected::text AS collected, app_share::text AS app_share, burn_share::text AS burn_share, at::text AS at
         FROM shipped_fees WHERE app_id = $1 ORDER BY shipped_fees.id DESC LIMIT $2::int`,
        [appId, limit],
      );
    },
    payouts(appId, limit) {
      return q(
        `SELECT sig, wallet, lamports::text AS lamports, reason, at::text AS at
         FROM shipped_payouts WHERE app_id = $1 ORDER BY shipped_payouts.id DESC LIMIT $2::int`,
        [appId, limit],
      );
    },
    totals() {
      return one(
        `SELECT
           (SELECT count(*) FROM shipped_coins WHERE status = 'live')::int AS coins,
           (SELECT COALESCE(sum(fees_total), 0) FROM shipped_coins)::text AS fees_total,
           (SELECT COALESCE(sum(app_paid), 0) FROM shipped_coins)::text AS paid,
           (SELECT count(*) FROM shipped_coins WHERE payout_wallet IS NOT NULL)::int AS claimed,
           (SELECT COALESCE(sum(tokens), 0) FROM shipped_burns WHERE kind = 'burn')::text AS burned,
           (SELECT v FROM shipped_meta WHERE k = 'last_crank') AS last_crank`,
      );
    },
  };
}
