// Building and signing transactions. Pure and offline: nothing here talks to the network,
// so the unit tests build, sign, decode and "land" the very same bytes the crank would send.

import bs58 from 'bs58';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createBurnInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { LAUNCH_PRIORITY_MICROLAMPORTS, LAUNCH_UNITS, PRIORITY_MICROLAMPORTS } from './constants.js';

export const PACKET_LIMIT = 1232;
const pk = (v) => (v instanceof PublicKey ? v : new PublicKey(v));

export function ataAddress(mint, owner, program) {
  return getAssociatedTokenAddressSync(pk(mint), pk(owner), true, pk(program)).toBase58();
}

const budget = (units, microLamports) => [
  ComputeBudgetProgram.setComputeUnitLimit({ units }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
];

/**
 * Wraps instructions in a v0 transaction paid by `payer` and signed by `payer` + `signers`.
 * Returns null when it does not fit in one packet, or when the set of required signers is not
 * exactly payer + signers (our keys never sign for anyone else, and nobody else must sign).
 */
export function buildInstructionTx({ payer, signers = [], instructions, blockhash, units = 200_000, priority = PRIORITY_MICROLAMPORTS }) {
  try {
    const message = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: blockhash,
      instructions: [...budget(units, priority), ...instructions],
    }).compileToV0Message();
    const all = [payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))];
    if (message.header.numRequiredSignatures !== all.length) return null;
    const required = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures);
    if (!all.every((s) => required.some((k) => k.equals(s.publicKey)))) return null;
    const tx = new VersionedTransaction(message);
    tx.sign(all);
    const bytes = tx.serialize();
    if (bytes.length > PACKET_LIMIT) return null;
    return { sig: bs58.encode(tx.signatures[0]), raw: Buffer.from(bytes).toString('base64') };
  } catch {
    return null;
  }
}

/** Plain SOL transfers out of `from` (the vault), network fee paid by `payer` (ops). */
export function buildTransfersTx({ payer, from, parts, blockhash }) {
  const instructions = parts
    .filter((p) => BigInt(p.lamports) > 0n)
    .map((p) => SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: pk(p.to), lamports: BigInt(p.lamports) }));
  if (!instructions.length) return null;
  return buildInstructionTx({ payer, signers: [from], instructions, blockhash, units: 1_000 + instructions.length * 450 });
}

/** Burns `amount` raw units of `mint` held in the wallet's own token account. */
export function buildBurnTx({ payer, mint, program, amount, blockhash }) {
  const programKey = pk(program);
  const account = getAssociatedTokenAddressSync(pk(mint), payer.publicKey, true, programKey);
  return buildInstructionTx({
    payer,
    instructions: [createBurnInstruction(account, pk(mint), payer.publicKey, BigInt(amount), [], programKey)],
    blockhash,
    units: 20_000,
  });
}

/**
 * Signs the swap transaction Jupiter returned. Refuses anything that is not "one signer, and
 * that signer is our wallet paying the fee": the wallet key never signs for anyone else.
 */
export function signSwapTx(base64, keypair) {
  const tx = VersionedTransaction.deserialize(Buffer.from(base64, 'base64'));
  const keys = tx.message.staticAccountKeys;
  if (tx.message.header.numRequiredSignatures !== 1 || !keys.length || !keys[0].equals(keypair.publicKey)) {
    throw new Error('swap transaction is not a single-signer transaction for this wallet');
  }
  tx.sign([keypair]);
  const bytes = tx.serialize();
  return { sig: bs58.encode(tx.signatures[0]), raw: Buffer.from(bytes).toString('base64') };
}

/**
 * The launch transaction for the launcher's wallet: fee payer = `user` (signs later, in
 * Phantom), signed here only by the new mint's key. Exactly two signers: the user and the mint.
 * Returns { tx (base64), bytes } or throws when it is malformed or too big.
 */
export function buildLaunchTx({ user, mint, instructions, blockhash }) {
  const message = new TransactionMessage({
    payerKey: pk(user),
    recentBlockhash: blockhash,
    instructions: [...budget(LAUNCH_UNITS, LAUNCH_PRIORITY_MICROLAMPORTS), ...instructions],
  }).compileToV0Message();
  const required = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures);
  if (required.length !== 2 || !required[0].equals(pk(user)) || !required[1].equals(mint.publicKey)) {
    throw new Error('launch transaction must be signed by exactly the user and the mint');
  }
  const tx = new VersionedTransaction(message);
  tx.sign([mint]);
  const bytes = tx.serialize();
  if (bytes.length > PACKET_LIMIT) throw new Error('launch transaction does not fit in one packet');
  return { tx: Buffer.from(bytes).toString('base64'), bytes: bytes.length };
}
