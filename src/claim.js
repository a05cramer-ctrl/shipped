// Claim codes. The developer proves they control the app by putting a code where only they can
// (the App Store description or "What's New", or their website; see proof.js):
//   code = "SHIPPED-" + the first 6 base32 characters (RFC 4648, A-Z 2-7) of
//          sha256(appId + wallet + MASTER_SEED as lowercase hex)
// The code names the wallet, so a new wallet needs a new code: that is the only way the payout
// wallet ever changes.

import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { CODE_CHARS, CODE_PREFIX } from './constants.js';
import { seedHex } from './keys.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A wallet a payout may go to: base58, 32 bytes, on the ed25519 curve (no program address). */
export function isWallet(v) {
  if (typeof v !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) return false;
  try {
    const k = new PublicKey(v);
    return k.toBase58() === v && PublicKey.isOnCurve(k.toBytes());
  } catch {
    return false;
  }
}

export function claimCode(appId, wallet, seed) {
  const hex = seedHex(seed);
  if (!hex) throw new Error('no seed');
  const digest = createHash('sha256').update(`${appId}${wallet}${hex}`, 'utf8').digest();
  return `${CODE_PREFIX}${base32(digest).slice(0, CODE_CHARS)}`;
}

/** Upper case, no tags, no whitespace, every dash-like character a plain "-". */
export function normalizeBio(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/[‐-―−﹘﹣－]/g, '-')
    .replace(/[\s​-‍﻿]+/g, '')
    .toUpperCase();
}

/**
 * The code is in the text: case, whitespace, odd dashes and HTML tags between its characters do
 * not matter. The text is also read with its tags kept, so a code inside an attribute
 * (<meta name="shipped" content="SHIPPED-AB3CD7">) counts too.
 */
export function bioHasCode(bio, code) {
  const want = normalizeBio(code);
  if (want.length <= CODE_PREFIX.length) return false;
  if (normalizeBio(bio).includes(want)) return true;
  const kept = String(bio || '')
    .replace(/[‐-―−﹘﹣－]/g, '-')
    .replace(/[\s​-‍﻿]+/g, '')
    .toUpperCase();
  return kept.includes(want);
}

export const textHasCode = bioHasCode;
