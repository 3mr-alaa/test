import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * Envelope encryption for data at rest (card vault, stored terminal keys).
 * AES-256-GCM with a random 96-bit IV per record and the key id embedded in the
 * ciphertext so master keys can be rotated without a flag day.
 *
 * Format: v1.<keyId>.<iv-b64>.<ciphertext-b64>.<tag-b64>
 */
export interface KeyRing {
  activeKeyId: string;
  keys: Record<string, Buffer>;
}

export class CryptoService {
  private readonly keyRing: KeyRing;

  constructor(masterKey: Buffer, keyId = 'mk-1', previousKeys: Record<string, Buffer> = {}) {
    if (masterKey.length !== 32) throw new Error('Master key must be 32 bytes');
    this.keyRing = { activeKeyId: keyId, keys: { ...previousKeys, [keyId]: masterKey } };
  }

  encrypt(plaintext: string | Buffer, aad?: string): string {
    const key = this.keyRing.keys[this.keyRing.activeKeyId]!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
    const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      'v1',
      this.keyRing.activeKeyId,
      iv.toString('base64'),
      ciphertext.toString('base64'),
      tag.toString('base64'),
    ].join('.');
  }

  decrypt(payload: string, aad?: string): Buffer {
    const parts = payload.split('.');
    if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('Malformed ciphertext envelope');
    const [, keyId, ivB64, ctB64, tagB64] = parts as [string, string, string, string, string];
    const key = this.keyRing.keys[keyId];
    if (!key) throw new Error(`Unknown master key id: ${keyId}`);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
  }

  decryptToString(payload: string, aad?: string): string {
    return this.decrypt(payload, aad).toString('utf8');
  }

  /**
   * Deterministic keyed digest. Used for API key lookup and PAN search tokens —
   * deterministic so it can be indexed, keyed so the table alone is useless.
   */
  blindIndex(value: string, domain: string): string {
    const key = this.keyRing.keys[this.keyRing.activeKeyId]!;
    return createHmac('sha256', key).update(`${domain}:${value}`).digest('hex');
  }

  hmacSha256(secret: Buffer | string, data: string): Buffer {
    return createHmac('sha256', secret).update(data, 'utf8').digest();
  }
}

export function safeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const bufA = typeof a === 'string' ? Buffer.from(a, 'utf8') : a;
  const bufB = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  if (bufA.length !== bufB.length) {
    // Still compare to keep the timing profile flat.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
