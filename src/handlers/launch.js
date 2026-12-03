// POST /api/launch {url, ticker, devBuySol, user} -> {ok, tx, mint, app}: the launch
//   transaction for Phantom (signed here by the new mint only). 409 when the app has a coin.
// POST /api/launch/confirm {sig} -> the launch landed: the coin goes live.
// (vercel.json rewrites /api/launch/confirm to /api/launch?action=confirm.)

import { loadConfig } from '../config.js';
import { makeChain } from '../chain.js';
import { allow, dbFailure, lastSegment, noDb, noSeed, query, readBody, send } from '../http.js';
import { makeIpfs } from '../ipfs.js';
import { makeKeys } from '../keys.js';
import { LaunchError, confirmLaunch, isSignature, prepareLaunch, validateLaunch } from '../launch.js';
import { neonStore } from '../neon.js';
import { makePump } from '../pump.cjs';
import { makeAppStore } from '../appstore.js';
import { realClock } from '../util.js';

let sharedPump = null;
let sharedAppStore = null;

export function create({
  cfg = loadConfig,
  store = (c) => neonStore(c.databaseUrl),
  keys = (c) => makeKeys(c.seed),
  chain = (c) => makeChain({ rpcUrl: c.rpcUrl }),
  pump = (rpc) => sharedPump || (sharedPump = makePump({ connection: () => rpc.connection() })),
  appstore = () => sharedAppStore || (sharedAppStore = makeAppStore()),
  ipfs = (c) => makeIpfs({ token: c.filebaseToken }),
  clock = realClock,
} = {}) {
  return async function launch(req, res) {
    if (!allow(req, res, ['POST'])) return;
    let c;
    try {
      c = cfg();
    } catch {
      return send(res, 500, { ok: false, error: 'configuration could not be read' });
    }
    const body = readBody(req);
    if (body.bad) return send(res, 400, { ok: false, error: 'bad_body', message: 'Send JSON.' });
    const db = store(c);
    if (!db) return noDb(res);
    const rpc = chain(c);
    const confirm = query(req, 'action') === 'confirm' || lastSegment(req) === 'confirm';
    if (confirm) {
      if (!isSignature(body.sig)) return send(res, 400, { ok: false, error: 'bad_sig' });
      try {
        const r = await confirmLaunch({ store: db, chain: rpc, clock }, body.sig);
        return send(res, 200, r);
      } catch (err) {
        if (err && /rpc /.test(String(err.message))) return send(res, 502, { ok: false, error: 'rpc_unreachable' });
        return dbFailure(res, err);
      }
    }
    const input = validateLaunch(body);
    if (input.error) return send(res, 400, { ok: false, ...input });
    const k = keys(c);
    if (!k) return noSeed(res);
    if (!c.filebaseToken) return send(res, 503, { ok: false, error: 'not_configured', message: 'FILEBASE_IPFS_TOKEN is not set.' });
    try {
      await db.ensureSchema();
    } catch (err) {
      return dbFailure(res, err);
    }
    try {
      const out = await prepareLaunch({ cfg: c, keys: k, store: db, chain: rpc, pump: pump(rpc), appstore: appstore(c), ipfs: ipfs(c), clock }, input);
      return send(res, 200, out);
    } catch (err) {
      if (err instanceof LaunchError) return send(res, err.status, { ok: false, error: err.error, message: err.message, ...(err.coin ? { coin: err.coin } : {}) });
      if (err && /rpc /.test(String(err.message))) return send(res, 502, { ok: false, error: 'rpc_unreachable', message: 'Solana RPC did not answer. Try again.' });
      if (err && (err.code || (err.cause && err.cause.code))) return dbFailure(res, err);
      return send(res, 500, { ok: false, error: 'launch_failed', message: 'The launch could not be prepared.' });
    }
  };
}

export default create();
