// Every wallet comes from one server seed (MASTER_SEED, hex, at least 32 bytes):
//   app vault = ed25519 key from sha256(seed || "shipped:app:<App Store app id>")
//   ops wallet   = ed25519 key from sha256(seed || "shipped:ops")
//   burn wallet  = ed25519 key from sha256(seed || "shipped:burn")
// The seed and the secret keys never leave this module's return values; nothing logs them.

import { createHash } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { APP_LABEL_PREFIX, BURN_LABEL, OPS_LABEL } from './constants.js';
import { isAppId } from './appstore.js';

export function seedBytes(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0 || clean.length < 64) return null;
  return Buffer.from(clean, 'hex');
}

/** The seed as one canonical lowercase hex string (used inside the claim code hash). */
export const seedHex = (hex) => {
  const b = seedBytes(hex);
  return b ? b.toString('hex') : null;
};

export const derive = (seed, label) =>
  Keypair.fromSeed(createHash('sha256').update(seed).update(Buffer.from(label, 'utf8')).digest());

/** Returns null when the seed is missing or too short, so callers can answer "not configured". */
export function makeKeys(seedHexText) {
  const seed = seedBytes(seedHexText);
  if (!seed) return null;
  const cache = new Map();
  const get = (label) => {
    if (!cache.has(label)) cache.set(label, derive(seed, label));
    return cache.get(label);
  };
  return {
    /** The vault of one App Store app: the creator of that app's coin. */
    vault(appId) {
      if (!isAppId(appId)) throw new Error('not an App Store app id');
      return get(`${APP_LABEL_PREFIX}${appId}`);
    },
    ops: () => get(OPS_LABEL),
    burn: () => get(BURN_LABEL),
  };
}
