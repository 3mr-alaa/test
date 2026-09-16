import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { CryptoService, safeEqual } from '../src/security/crypto.js';
import { keyCheckValue, fixParity, generateWorkingKey, unwrapKey, wrapKey } from '../src/security/des.js';
import { decodePinBlock, encodePinBlock, translatePinBlock, verifyPinBlockIntegrity } from '../src/security/pinblock.js';
import { computeMacHex, retailMac, verifyMacHex } from '../src/security/mac.js';
import { SoftwareHsm } from '../src/security/hsm.js';
import { tdesEncryptEcb } from '../src/security/des.js';

const PAN = '4111111111111111';

describe('envelope encryption', () => {
  const crypto = new CryptoService(randomBytes(32), 'mk-test');

  it('round-trips a value', () => {
    const payload = crypto.encrypt(PAN, 'card-vault');
    expect(payload).not.toContain(PAN);
    expect(crypto.decryptToString(payload, 'card-vault')).toBe(PAN);
  });

  it('produces a different ciphertext each time (random IV)', () => {
    expect(crypto.encrypt(PAN)).not.toBe(crypto.encrypt(PAN));
  });

  it('fails when the associated data does not match', () => {
    const payload = crypto.encrypt(PAN, 'card-vault');
    expect(() => crypto.decryptToString(payload, 'other')).toThrow();
  });

  it('fails when the ciphertext is tampered with', () => {
    const parts = crypto.encrypt(PAN, 'card-vault').split('.');
    const corrupted = Buffer.from(parts[3]!, 'base64');
    corrupted[0] ^= 0xff;
    parts[3] = corrupted.toString('base64');
    expect(() => crypto.decryptToString(parts.join('.'), 'card-vault')).toThrow();
  });

  it('gives a stable, keyed blind index', () => {
    const other = new CryptoService(randomBytes(32), 'mk-other');
    expect(crypto.blindIndex(PAN, 'pan')).toBe(crypto.blindIndex(PAN, 'pan'));
    expect(crypto.blindIndex(PAN, 'pan')).not.toBe(crypto.blindIndex(PAN, 'api-key'));
    expect(crypto.blindIndex(PAN, 'pan')).not.toBe(other.blindIndex(PAN, 'pan'));
  });

  it('compares in constant time without throwing on length mismatch', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('TDEA key handling', () => {
  it('computes the standard key check value', () => {
    // KCV = leftmost 3 bytes of E(key, 0x0000000000000000)
    const key = Buffer.alloc(24, 1);
    expect(keyCheckValue(key)).toBe(tdesEncryptEcb(key, Buffer.alloc(8)).subarray(0, 3).toString('hex').toUpperCase());
  });

  it('wraps and unwraps a working key under a KEK', () => {
    const kek = generateWorkingKey(16);
    const working = generateWorkingKey(16);
    const wrapped = wrapKey(kek, working);
    expect(unwrapKey(kek, wrapped).subarray(0, 16).equals(working)).toBe(true);
  });

  it('forces odd parity on every byte', () => {
    const key = fixParity(Buffer.alloc(16, 0));
    for (const byte of key) {
      let ones = 0;
      for (let bit = 0; bit < 8; bit++) if ((byte >> bit) & 1) ones++;
      expect(ones % 2).toBe(1);
    }
  });
});

describe('PIN blocks', () => {
  it('round-trips an ISO format 0 block', () => {
    const block = encodePinBlock('1234', PAN, '0');
    expect(block).toHaveLength(8);
    expect(decodePinBlock(block, PAN)).toEqual({ pin: '1234', format: '0' });
  });

  it('round-trips a format 3 block with random padding', () => {
    const a = encodePinBlock('123456', PAN, '3');
    const b = encodePinBlock('123456', PAN, '3');
    expect(a.equals(b)).toBe(false);
    expect(decodePinBlock(a, PAN).pin).toBe('123456');
  });

  it('round-trips a format 1 block', () => {
    const block = encodePinBlock('4321', PAN, '1');
    expect(decodePinBlock(block, PAN)).toEqual({ pin: '4321', format: '1' });
  });

  it('never recovers the right PIN from a format 0 block under the wrong PAN', () => {
    // Format 0 carries no integrity check: a wrong PAN yields either a
    // malformed block or a different PIN, never the original one.
    const block = encodePinBlock('1234', PAN, '0');
    let recovered: string | null = null;
    try {
      recovered = decodePinBlock(block, '5500005555555559').pin;
    } catch {
      recovered = null;
    }
    expect(recovered).not.toBe('1234');
  });

  it('translates from a terminal key to a zone key, preserving the PIN', () => {
    const tpk = generateWorkingKey(16);
    const zpk = generateWorkingKey(16);
    const underTpk = tdesEncryptEcb(tpk, encodePinBlock('9876', PAN, '0'));

    const underZpk = translatePinBlock({ pinBlock: underTpk, fromKey: tpk, toKey: zpk, pan: PAN });
    expect(underZpk.equals(underTpk)).toBe(false);
    expect(verifyPinBlockIntegrity(underZpk, zpk, PAN)).toBe(true);
    expect(verifyPinBlockIntegrity(underZpk, tpk, PAN)).toBe(false);
  });

  it('rejects PINs outside 4..12 digits', () => {
    expect(() => encodePinBlock('123', PAN)).toThrow();
    expect(() => encodePinBlock('1234567890123', PAN)).toThrow();
  });
});

describe('retail MAC (ISO 9797-1 algorithm 3)', () => {
  const key = Buffer.from('0123456789ABCDEFFEDCBA9876543210', 'hex');

  it('is deterministic and 8 bytes long', () => {
    const mac = retailMac(key, Buffer.from('0200hello'));
    expect(mac).toHaveLength(8);
    expect(retailMac(key, Buffer.from('0200hello')).equals(mac)).toBe(true);
  });

  it('changes when a single bit of the message changes', () => {
    expect(computeMacHex(key, Buffer.from('0200hello'))).not.toBe(computeMacHex(key, Buffer.from('0200hellp')));
  });

  it('changes when the key changes', () => {
    const other = Buffer.from('FEDCBA98765432100123456789ABCDEF', 'hex');
    expect(computeMacHex(key, Buffer.from('msg'))).not.toBe(computeMacHex(other, Buffer.from('msg')));
  });

  it('verifies case-insensitively and rejects a wrong MAC', () => {
    const mac = computeMacHex(key, Buffer.from('data'));
    expect(verifyMacHex(key, Buffer.from('data'), mac.toLowerCase())).toBe(true);
    expect(verifyMacHex(key, Buffer.from('data'), '0000000000000000')).toBe(false);
  });
});

describe('software HSM', () => {
  const hsm = new SoftwareHsm(Buffer.from('0123456789ABCDEFFEDCBA9876543210', 'hex'));

  it('generates keys that never appear in the clear', async () => {
    const { wrapped, kcv } = await hsm.generateKey('TPK');
    expect(kcv).toMatch(/^[0-9A-F]{6}$/);
    expect(await hsm.kcvOf(wrapped)).toBe(kcv);
  });

  it('exports a session key under a TMK and imports it back', async () => {
    const tmk = await hsm.generateKey('TMK');
    const tpk = await hsm.generateKey('TPK');
    const exported = await hsm.exportKeyUnderTmk(tpk.wrapped, tmk.wrapped);
    expect(exported.kcv).toBe(tpk.kcv);

    const imported = await hsm.importKeyUnderTmk(exported.cryptogram, tmk.wrapped);
    expect(imported.kcv).toBe(tpk.kcv);
  });

  it('translates a PIN block between two zone keys', async () => {
    const tpk = await hsm.generateKey('TPK');
    const zpk = await hsm.generateKey('ZPK');
    const clear = encodePinBlock('1234', PAN, '0');
    const underTpk = tdesEncryptEcb(unwrapKey(Buffer.from('0123456789ABCDEFFEDCBA9876543210', 'hex'), tpk.wrapped), clear)
      .toString('hex').toUpperCase();

    const underZpk = await hsm.translatePin({
      pinBlockHex: underTpk, fromWrappedKey: tpk.wrapped, toWrappedKey: zpk.wrapped, pan: PAN,
    });
    expect(underZpk).not.toBe(underTpk);
    expect(await hsm.verifyPinBlock({ pinBlockHex: underZpk, wrappedKey: zpk.wrapped, pan: PAN })).toBe(true);
  });

  it('computes and verifies a MAC under a stored key', async () => {
    const tak = await hsm.generateKey('TAK');
    const mac = await hsm.computeMac(tak.wrapped, Buffer.from('0200payload'));
    expect(await hsm.verifyMac(tak.wrapped, Buffer.from('0200payload'), mac)).toBe(true);
    expect(await hsm.verifyMac(tak.wrapped, Buffer.from('0200payloaX'), mac)).toBe(false);
  });
});
