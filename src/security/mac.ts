import { createCipheriv, createDecipheriv } from 'node:crypto';
import { normaliseKey, xorBuffers } from './des.js';

/**
 * ISO 9797-1 MAC Algorithm 3 ("retail MAC"): single-DES CBC chain over the
 * padded message under K1, then decrypt the final block under K2 and re-encrypt
 * under K1. Padding method 1 (zero fill) or 2 (0x80 then zero fill).
 *
 * Single DES lives in OpenSSL's legacy provider, so each single-DES step is
 * expressed as 3DES with K1=K2=K3 — mathematically identical, always available.
 */
function desEcb(key8: Buffer, block: Buffer, mode: 'encrypt' | 'decrypt'): Buffer {
  const key24 = Buffer.concat([key8, key8, key8]);
  const cipher = mode === 'encrypt'
    ? createCipheriv('des-ede3', key24, null)
    : createDecipheriv('des-ede3', key24, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

export function pad(data: Buffer, method: 1 | 2 = 2): Buffer {
  if (method === 2) {
    const padded = Buffer.concat([data, Buffer.from([0x80])]);
    const remainder = padded.length % 8;
    return remainder === 0 ? padded : Buffer.concat([padded, Buffer.alloc(8 - remainder)]);
  }
  const remainder = data.length % 8;
  if (data.length > 0 && remainder === 0) return data;
  return Buffer.concat([data, Buffer.alloc(8 - remainder)]);
}

export function retailMac(key: Buffer, data: Buffer, paddingMethod: 1 | 2 = 2): Buffer {
  const full = normaliseKey(key);
  const k1 = full.subarray(0, 8);
  const k2 = full.subarray(8, 16);
  const blocks = pad(data, paddingMethod);

  let chain: Buffer = Buffer.alloc(8);
  for (let i = 0; i < blocks.length; i += 8) {
    chain = desEcb(k1, xorBuffers(chain, blocks.subarray(i, i + 8)), 'encrypt');
  }
  return desEcb(k1, desEcb(k2, chain, 'decrypt'), 'encrypt');
}

/** 8-byte MAC as 16 uppercase hex characters, as carried in DE 64/128. */
export function computeMacHex(key: Buffer, data: Buffer): string {
  return retailMac(key, data).toString('hex').toUpperCase();
}

export function verifyMacHex(key: Buffer, data: Buffer, macHex: string): boolean {
  const expected = computeMacHex(key, data);
  const given = macHex.toUpperCase();
  if (expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
