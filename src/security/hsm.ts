import { generateWorkingKey, keyCheckValue, tdesDecryptEcb, unwrapKey, wrapKey } from './des.js';
import { translatePinBlock, verifyPinBlockIntegrity, type PinBlockFormat } from './pinblock.js';

/**
 * Cryptographic service provider.
 *
 * `SoftwareHsm` performs the key hierarchy in process under the LMK. It is
 * correct and testable, and it is what the reference deployment runs, but a
 * card-scheme-certified production installation swaps in a real HSM
 * (Thales payShield / Utimaco / Atalla) by implementing this same interface —
 * every call site goes through it, so nothing else in the switch changes.
 */
export interface Hsm {
  /** Generate a working key, returned wrapped under the LMK plus its KCV. */
  generateKey(type: KeyType): Promise<{ wrapped: string; kcv: string }>;
  /** Wrap a working key under a terminal master key for delivery to the POS. */
  exportKeyUnderTmk(wrappedKey: string, wrappedTmk: string): Promise<{ cryptogram: string; kcv: string }>;
  /** Import a key that arrived wrapped under a TMK/ZMK. */
  importKeyUnderTmk(cryptogram: string, wrappedTmk: string): Promise<{ wrapped: string; kcv: string }>;
  /** Translate a PIN block from the terminal PIN key to the acquirer zone PIN key. */
  translatePin(args: {
    pinBlockHex: string;
    fromWrappedKey: string;
    toWrappedKey: string;
    pan: string;
    toFormat?: PinBlockFormat;
  }): Promise<string>;
  verifyPinBlock(args: { pinBlockHex: string; wrappedKey: string; pan: string }): Promise<boolean>;
  /** Compute/verify a message authentication code under a terminal auth key. */
  computeMac(wrappedKey: string, data: Buffer): Promise<string>;
  verifyMac(wrappedKey: string, data: Buffer, macHex: string): Promise<boolean>;
  kcvOf(wrappedKey: string): Promise<string>;
}

export type KeyType = 'TMK' | 'TPK' | 'TAK' | 'ZPK' | 'ZAK' | 'ZMK';

export class SoftwareHsm implements Hsm {
  constructor(private readonly lmk: Buffer) {
    if (![16, 24].includes(lmk.length)) throw new Error('LMK must be 16 or 24 bytes');
  }

  async generateKey(_type: KeyType): Promise<{ wrapped: string; kcv: string }> {
    const key = generateWorkingKey(16);
    try {
      return { wrapped: wrapKey(this.lmk, key), kcv: keyCheckValue(key) };
    } finally {
      key.fill(0);
    }
  }

  async exportKeyUnderTmk(wrappedKey: string, wrappedTmk: string): Promise<{ cryptogram: string; kcv: string }> {
    const key = unwrapKey(this.lmk, wrappedKey);
    const tmk = unwrapKey(this.lmk, wrappedTmk);
    try {
      return { cryptogram: wrapKey(tmk, key), kcv: keyCheckValue(key) };
    } finally {
      key.fill(0);
      tmk.fill(0);
    }
  }

  async importKeyUnderTmk(cryptogram: string, wrappedTmk: string): Promise<{ wrapped: string; kcv: string }> {
    const tmk = unwrapKey(this.lmk, wrappedTmk);
    try {
      const key = tdesDecryptEcb(tmk, Buffer.from(cryptogram, 'hex'));
      try {
        return { wrapped: wrapKey(this.lmk, key), kcv: keyCheckValue(key) };
      } finally {
        key.fill(0);
      }
    } finally {
      tmk.fill(0);
    }
  }

  async translatePin(args: {
    pinBlockHex: string;
    fromWrappedKey: string;
    toWrappedKey: string;
    pan: string;
    toFormat?: PinBlockFormat;
  }): Promise<string> {
    const fromKey = unwrapKey(this.lmk, args.fromWrappedKey);
    const toKey = unwrapKey(this.lmk, args.toWrappedKey);
    try {
      const out = translatePinBlock({
        pinBlock: Buffer.from(args.pinBlockHex, 'hex'),
        fromKey,
        toKey,
        pan: args.pan,
        toFormat: args.toFormat ?? '0',
      });
      return out.toString('hex').toUpperCase();
    } finally {
      fromKey.fill(0);
      toKey.fill(0);
    }
  }

  async verifyPinBlock(args: { pinBlockHex: string; wrappedKey: string; pan: string }): Promise<boolean> {
    const key = unwrapKey(this.lmk, args.wrappedKey);
    try {
      return verifyPinBlockIntegrity(Buffer.from(args.pinBlockHex, 'hex'), key, args.pan);
    } finally {
      key.fill(0);
    }
  }

  async computeMac(wrappedKey: string, data: Buffer): Promise<string> {
    const { computeMacHex } = await import('./mac.js');
    const key = unwrapKey(this.lmk, wrappedKey);
    try {
      return computeMacHex(key, data);
    } finally {
      key.fill(0);
    }
  }

  async verifyMac(wrappedKey: string, data: Buffer, macHex: string): Promise<boolean> {
    const { verifyMacHex } = await import('./mac.js');
    const key = unwrapKey(this.lmk, wrappedKey);
    try {
      return verifyMacHex(key, data, macHex);
    } finally {
      key.fill(0);
    }
  }

  async kcvOf(wrappedKey: string): Promise<string> {
    const key = unwrapKey(this.lmk, wrappedKey);
    try {
      return keyCheckValue(key);
    } finally {
      key.fill(0);
    }
  }
}
