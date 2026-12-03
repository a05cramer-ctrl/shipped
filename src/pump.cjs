// pump.fun through the official SDKs (@pump-fun/pump-sdk 4.3.1, @pump-fun/pump-swap-sdk 2.2.0,
// the versions the sister backends use). Functions used, as read from the installed packages:
//   PUMP_SDK.createV2Instruction / #createV2AndBuyInstructions (the launch: `creator` is an
//     argument of create_v2, separate from the paying/signing `user`),
//   getBuyTokenAmountFromSolAmount (dev-buy quote on a curve that does not exist yet),
//   OnlinePumpSdk#fetchGlobal / #fetchFeeConfig / #getCreatorVaultBalanceBothPrograms /
//     #collectCoinCreatorFeeInstructions,
//   PUMP_SDK.decodeBondingCurveNullable / sweepCreatorFeeInstruction / sweepPoolCreatorFeeInstruction,
//   bondingCurvePda, normalizeQuoteMint (pump-sdk); PUMP_AMM_SDK.decodePoolNullable,
//   canonicalPumpPoolPda (pump-swap-sdk).
// The crank only sees the small object returned by makePump(), which tests replace with a fake;
// launchInstructions() is pure and is tested against the real SDK offline.
//
// CommonJS on purpose (as in the sisters): the SDK's ES-module build cannot be loaded by plain
// Node, so `node --test` would fail on an `import`; require() loads its CommonJS build.

const BN = require('bn.js');
const { PublicKey, SystemProgram } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID, createCloseAccountInstruction, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const {
  OnlinePumpSdk,
  PUMP_SDK,
  bondingCurvePda,
  getBuyTokenAmountFromSolAmount,
  normalizeQuoteMint,
} = require('@pump-fun/pump-sdk');
const { PUMP_AMM_SDK, canonicalPumpPoolPda } = require('@pump-fun/pump-swap-sdk');

const NATIVE = new PublicKey('So11111111111111111111111111111111111111112');
const ATA_RENT = 2039280n; // rent of a token account (165 bytes)
const bn = (v) => BigInt(v.toString());

function pumpAddresses(mint) {
  const m = new PublicKey(mint);
  return { bondingCurve: bondingCurvePda(m).toBase58(), pool: canonicalPumpPoolPda(m).toBase58() };
}

/**
 * The launch: create_v2 (SOL-quoted, not mayhem) with `creator` = the app's vault and
 * `user` = the launcher, who pays and signs; with a dev buy also the launcher's token account
 * and the first buy. Pure apart from the async SDK builders (no network).
 * -> { instructions, tokens (BigInt, 0n without a dev buy) }
 */
async function launchInstructions({ global, feeConfig = null, mint, name, symbol, uri, creator, user, devBuyLamports = 0n }) {
  const m = new PublicKey(mint);
  const c = new PublicKey(creator);
  const u = new PublicKey(user);
  const lamports = BigInt(devBuyLamports);
  if (lamports <= 0n) {
    const ix = await PUMP_SDK.createV2Instruction({ mint: m, name, symbol, uri, creator: c, user: u, mayhemMode: false });
    return { instructions: [ix], tokens: 0n };
  }
  const solAmount = new BN(lamports.toString());
  const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: solAmount });
  if (amount.lten(0)) throw new Error('dev buy is too small to buy any token');
  const instructions = await PUMP_SDK.createV2AndBuyInstructions({
    global, mint: m, name, symbol, uri, creator: c, user: u, amount, solAmount, mayhemMode: false,
  });
  return { instructions, tokens: bn(amount) };
}

/** `connection` is a function returning a web3.js Connection (created on first use). */
function makePump({ connection, now = () => Date.now() }) {
  let online = null;
  let globals = null;
  const sdk = () => online || (online = new OnlinePumpSdk(connection()));

  return {
    addresses: pumpAddresses,
    launchInstructions,

    /** { global, feeConfig } cached for a minute (one Vercel instance). */
    async globals() {
      if (globals && now() - globals.at < 60_000) return globals;
      const [global, feeConfig] = await Promise.all([sdk().fetchGlobal(), sdk().fetchFeeConfig().catch(() => null)]);
      globals = { at: now(), global, feeConfig };
      return globals;
    },

    /** The bonding curve and the canonical PumpSwap pool of a coin, decoded. */
    async state(mint) {
      const a = pumpAddresses(mint);
      const [curveInfo, poolInfo] = await connection().getMultipleAccountsInfo([new PublicKey(a.bondingCurve), new PublicKey(a.pool)]);
      const curve = curveInfo ? PUMP_SDK.decodeBondingCurveNullable(curveInfo) : null;
      const pool = poolInfo ? PUMP_AMM_SDK.decodePoolNullable(poolInfo) : null;
      return {
        ...a,
        curve: curve
          ? { creator: curve.creator.toBase58(), complete: !!curve.complete, creatorFee: bn(curve.creatorFee), solQuote: normalizeQuoteMint(curve.quoteMint).equals(NATIVE) }
          : null,
        pool: pool ? { coinCreator: pool.coinCreator.toBase58(), creatorFees: bn(pool.creatorFees) } : null,
      };
    },

    /** Lamports waiting for `wallet` as a creator: pump creator vault + PumpSwap coin-creator vault. */
    async creatorWaiting(wallet) {
      return bn(await sdk().getCreatorVaultBalanceBothPrograms(new PublicKey(wallet)));
    },

    /**
     * Collect for a vault that is the coin's creator, network fee and new accounts paid by
     * `ops`. Groups, in order: the sweeps of un-swept creator buckets (curve, pool), then the
     * collect of both vaults + the close of the vault's WSOL account into the vault (the SDK
     * only closes it when the creator pays) + when ops had to open that WSOL account in this
     * transaction, the vault pays its rent back to ops. So the vault's SOL change in the
     * transaction is exactly the fees collected.
     */
    async collectInstructions({ mint, vault, ops, state }) {
      const v = new PublicKey(vault);
      const o = new PublicKey(ops);
      const m = new PublicKey(mint);
      const sweeps = [];
      if (state.curve && state.curve.creator === vault && state.curve.creatorFee > 0n) {
        sweeps.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: o, mint: m, creator: v, quoteMint: NATIVE }));
      }
      if (state.pool && state.pool.coinCreator === vault && state.pool.creatorFees > 0n) {
        sweeps.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: o, mint: m, coinCreator: v, quoteMint: NATIVE }));
      }
      const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, v, true, TOKEN_PROGRAM_ID);
      const existed = !!(await connection().getAccountInfo(wsol));
      const collect = await sdk().collectCoinCreatorFeeInstructions(v, o);
      collect.push(createCloseAccountInstruction(wsol, v, v, [], TOKEN_PROGRAM_ID));
      if (!existed) collect.push(SystemProgram.transfer({ fromPubkey: v, toPubkey: o, lamports: ATA_RENT }));
      return [sweeps, collect].filter((g) => g.length);
    },
  };
}

module.exports = { makePump, pumpAddresses, launchInstructions, ATA_RENT };
