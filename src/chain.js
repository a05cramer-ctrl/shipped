// Reading and writing Solana through plain JSON-RPC, with a timeout on every call (the crank
// has 45 seconds, so nothing may hang). `fetchImpl` is injected; tests never touch the network.
// The crank only depends on the object this returns, which is what test/fakes.mjs imitates.

import { Connection } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './constants.js';

const u64 = (buf, offset) => buf.readBigUInt64LE(offset);

export class RpcError extends Error {
  constructor(method, detail) {
    super(`rpc ${method}: ${detail}`);
    this.method = method;
  }
}

export function makeChain({ rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  let id = 0;

  async function rpc(method, params, { url = rpcUrl, timeout = timeoutMs } = {}) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new RpcError(method, err && err.name === 'TimeoutError' ? 'timeout' : 'network');
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      throw new RpcError(method, `http ${res.status}`);
    }
    if (!body || body.error) {
      const e = body && body.error;
      const err = new RpcError(method, e ? `${e.code}: ${String(e.message).slice(0, 200)}` : `http ${res.status}`);
      err.rpcCode = e ? e.code : null;
      err.logs = e && e.data && Array.isArray(e.data.logs) ? e.data.logs.slice(-6) : null;
      throw err;
    }
    return body.result;
  }

  const toAccount = (a) =>
    a ? { owner: a.owner, lamports: BigInt(a.lamports), data: Buffer.from(a.data[0], 'base64') } : null;

  const chain = {
    rpcUrl,

    async getBalance(address) {
      const r = await rpc('getBalance', [address, { commitment: 'confirmed' }]);
      return BigInt(r.value);
    },
    async getAccount(address) {
      const r = await rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }]);
      return toAccount(r.value);
    },
    async getAccounts(addresses) {
      const out = [];
      for (let i = 0; i < addresses.length; i += 100) {
        const r = await rpc('getMultipleAccounts', [addresses.slice(i, i + 100), { encoding: 'base64', commitment: 'confirmed' }]);
        for (const a of r.value) out.push(toAccount(a));
      }
      return out;
    },
    async rentExempt(size) {
      return BigInt(await rpc('getMinimumBalanceForRentExemption', [size]));
    },
    blockHeight(commitment = 'confirmed') {
      return rpc('getBlockHeight', [{ commitment }]);
    },
    async latestBlockhash() {
      const r = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
    },
    /** null = the cluster does not know this signature. `slot` is the slot the transaction is in. */
    async sigStatuses(sigs) {
      const out = [];
      for (let i = 0; i < sigs.length; i += 200) {
        const r = await rpc('getSignatureStatuses', [sigs.slice(i, i + 200), { searchTransactionHistory: true }]);
        for (const v of r.value) {
          out.push(
            v
              ? {
                  confirmed: v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized',
                  err: v.err || null,
                  slot: Number.isSafeInteger(v.slot) ? v.slot : null,
                }
              : null,
          );
        }
      }
      return out;
    },
    /** Sends an already signed transaction (base64). Preflight stays on. */
    sendRaw(rawBase64) {
      return rpc('sendTransaction', [rawBase64, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 }]);
    },
    /**
     * What a confirmed transaction really did to `owner`: { sol, token, rent } (BigInt, signed),
     * or null when the node cannot return the transaction (yet) or it failed. See effectOf.
     */
    async txEffect(sig, owner, mint, tokenAccount) {
      const r = await chain.getTransaction(sig);
      return effectOf(r, owner, mint, tokenAccount);
    },
    /** The confirmed transaction (encoding "json"), or null when the node does not have it. */
    getTransaction(sig) {
      return rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    },
    /** Amount in one token account (0 when it does not exist). */
    async tokenBalance(tokenAccount) {
      const a = await chain.getAccount(tokenAccount);
      if (!a || a.data.length < 72 || (a.owner !== TOKEN_PROGRAM && a.owner !== TOKEN_2022_PROGRAM)) return 0n;
      return u64(a.data, 64);
    },
    /** { program, decimals } of an SPL mint (Token or Token-2022), or null when it is not a mint. */
    async mintInfo(address) {
      const a = await chain.getAccount(address);
      return parseMint(a);
    },

    /** A web3.js Connection for the pump SDKs (they need one). Same URL, same timeout. */
    connection() {
      if (!chain._connection) {
        chain._connection = new Connection(rpcUrl, {
          commitment: 'confirmed',
          disableRetryOnRateLimit: true,
          fetch: (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
        });
      }
      return chain._connection;
    },
  };
  return chain;
}

/** Reads owner program and decimals out of a raw mint account. */
export function parseMint(account) {
  if (!account) return null;
  if (account.owner !== TOKEN_PROGRAM && account.owner !== TOKEN_2022_PROGRAM) return null;
  const d = account.data;
  if (d.length < 82) return null;
  if (account.owner === TOKEN_PROGRAM && d.length !== 82) return null;
  // Token-2022: byte 165 is the account type (1 = mint) when extensions are present
  if (account.owner === TOKEN_2022_PROGRAM && d.length > 82 && (d.length <= 165 || d[165] !== 1)) return null;
  if (d[45] !== 1) return null; // is_initialized
  return { program: account.owner, decimals: d[44], raw: account };
}

/**
 * Reads a getTransaction answer (encoding "json", version 0 allowed). For the wallet `owner`:
 *   sol    lamports the wallet gained (negative: spent), network fee included
 *   token  raw units of `mint` the wallet gained (negative: sold), over all its token accounts
 *   rent   lamports that went INTO `tokenAccount` (the rent of a token account this
 *          transaction opened; 0 when it already existed)
 * Account keys are the static keys followed by the lookup-table ones (writable, then readonly),
 * which is the order of preBalances / postBalances. null when anything needed is missing.
 */
export function effectOf(tx, owner, mint, tokenAccount) {
  if (!tx || !tx.meta || tx.meta.err || !tx.transaction || !tx.transaction.message) return null;
  const { meta } = tx;
  const stat = tx.transaction.message.accountKeys;
  if (!Array.isArray(stat) || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)) return null;
  const loaded = meta.loadedAddresses || {};
  const keys = [...stat, ...(loaded.writable || []), ...(loaded.readonly || [])].map((k) => (typeof k === 'string' ? k : k && k.pubkey));
  const delta = (address) => {
    const i = keys.indexOf(address);
    if (i < 0 || meta.preBalances[i] === undefined || meta.postBalances[i] === undefined) return null;
    return BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]);
  };
  const sol = delta(owner);
  if (sol === null) return null;
  const sum = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((b) => b && b.mint === mint && b.owner === owner && b.uiTokenAmount)
      .reduce((t, b) => t + BigInt(b.uiTokenAmount.amount), 0n);
  const rent = tokenAccount ? delta(tokenAccount) : null;
  return { sol, token: sum(meta.postTokenBalances) - sum(meta.preTokenBalances), rent: rent !== null && rent > 0n ? rent : 0n };
}
