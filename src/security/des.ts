import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * TDEA (3DES) primitives used by the payment key hierarchy.
 *
 * Node exposes des-ede3 (double/triple length, ECB) and des-ede3-cbc. Keys are
 * normalised to 24 bytes: a 16-byte (double length) key becomes K1|K2|K1, which
 * is exactly what 2-key TDEA specifies.
 */
export function normaliseKey(key: Buffer): Buffer {
  if (key.length === 24) return key;
  if (key.length === 16) return Buffer.concat([key, key.subarray(0, 8)]);
  if (key.length === 8) return Buffer.concat([key, key, key]);
  throw new Error(`Invalid TDEA key length: ${key.length} bytes (expected 8, 16 or 24)`);
}

export function tdesEncryptEcb(key: Buffer, data: Buffer): Buffer {
  if (data.length % 8 !== 0) throw new Error('TDEA input must be a multiple of 8 bytes');
  const cipher = createCipheriv('des-ede3', normaliseKey(key), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function tdesDecryptEcb(key: Buffer, data: Buffer): Buffer {
  if (data.length % 8 !== 0) throw new Error('TDEA input must be a multiple of 8 bytes');
  const decipher = createDecipheriv('des-ede3', normaliseKey(key), null);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function tdesEncryptCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const cipher = createCipheriv('des-ede3-cbc', normaliseKey(key), iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function tdesDecryptCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const decipher = createDecipheriv('des-ede3-cbc', normaliseKey(key), iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** Key Check Value: first 3 bytes of the all-zero block encrypted under the key. */
export function keyCheckValue(key: Buffer): string {
  return tdesEncryptEcb(key, Buffer.alloc(8)).subarray(0, 3).toString('hex').toUpperCase();
}

/** Encrypt a working key under a key-encryption key (ECB, as the ANSI TR-31 predecessors do). */
export function wrapKey(kek: Buffer, workingKey: Buffer): string {
  return tdesEncryptEcb(kek, normaliseKey(workingKey).subarray(0, 16)).toString('hex').toUpperCase();
}

export function unwrapKey(kek: Buffer, wrappedHex: string): Buffer {
  return tdesDecryptEcb(kek, Buffer.from(wrappedHex, 'hex'));
}

/** DES keys use odd parity per byte; HSMs reject keys that do not. */
export function fixParity(key: Buffer): Buffer {
  const out = Buffer.from(key);
  for (let i = 0; i < out.length; i++) {
    const byte = out[i]!;
    let ones = 0;
    for (let bit = 1; bit < 8; bit++) if ((byte >> bit) & 1) ones++;
    out[i] = (byte & 0xfe) | (ones % 2 === 0 ? 1 : 0);
  }
  return out;
}

export function generateWorkingKey(lengthBytes: 16 | 24 = 16): Buffer {
  return fixParity(randomBytes(lengthBytes));
}

export function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(Math.min(a.length, b.length));
  for (let i = 0; i < out.length; i++) out[i] = a[i]! ^ b[i]!;
  return out;
}
