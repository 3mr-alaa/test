import { randomBytes } from 'node:crypto';
import { tdesDecryptEcb, tdesEncryptEcb, xorBuffers } from './des.js';

/**
 * PIN block handling (ISO 9564-1 formats 0, 1 and 3).
 *
 * Clear PIN material exists only inside these functions, never in a log line,
 * a database column or an error message. In a PCI-certified deployment the same
 * operations are performed inside an HSM — see HsmPinTranslator in hsm.ts for
 * the drop-in replacement.
 */
export type PinBlockFormat = '0' | '1' | '3';

function panBlock(pan: string): Buffer {
  // 12 rightmost PAN digits excluding the check digit, left-padded with zeros.
  const digits = pan.replace(/\D/g, '');
  const twelve = digits.slice(-13, -1).padStart(12, '0');
  return Buffer.from(`0000${twelve}`, 'hex');
}

export function encodePinBlock(pin: string, pan: string, format: PinBlockFormat = '0'): Buffer {
  if (!/^\d{4,12}$/.test(pin)) throw new Error('PIN must be 4 to 12 digits');
  const len = pin.length.toString(16).padStart(2, '0');

  if (format === '1') {
    const fill = randomBytes(8).toString('hex').toUpperCase().slice(0, 14 - pin.length);
    return Buffer.from(`1${len[1]}${pin}${fill}`.slice(0, 16), 'hex');
  }

  const fillChar = format === '3' ? null : 'F';
  let fill = '';
  const fillLen = 14 - pin.length;
  if (fillChar) {
    fill = fillChar.repeat(fillLen);
  } else {
    // Format 3 pads with random values in the range A..F.
    const bytes = randomBytes(fillLen);
    for (const b of bytes) fill += 'ABCDEF'[b % 6];
  }
  const pinField = Buffer.from(`${format}${len[1]}${pin}${fill}`, 'hex');
  return xorBuffers(pinField, panBlock(pan));
}

/**
 * Recover the PIN from a clear block. Note that formats 0 and 3 carry no
 * integrity check: decoding under the wrong PAN usually yields a different but
 * still well-formed PIN rather than an error. Only the issuer can tell whether a
 * PIN is right — this function just parses.
 */
export function decodePinBlock(clearBlock: Buffer, pan: string): { pin: string; format: PinBlockFormat } {
  if (clearBlock.length !== 8) throw new Error('PIN block must be 8 bytes');
  const asHex = clearBlock.toString('hex').toUpperCase();
  const format = asHex[0] as PinBlockFormat;

  if (format === '1') {
    const length = Number.parseInt(asHex[1]!, 16);
    return { pin: asHex.slice(2, 2 + length), format: '1' };
  }
  if (format !== '0' && format !== '3') throw new Error(`Unsupported PIN block format ${format}`);

  const pinField = xorBuffers(clearBlock, panBlock(pan)).toString('hex').toUpperCase();
  const length = Number.parseInt(pinField[1]!, 16);
  if (length < 4 || length > 12) throw new Error('PIN block integrity check failed');
  const pin = pinField.slice(2, 2 + length);
  if (!/^\d+$/.test(pin)) throw new Error('PIN block integrity check failed');
  return { pin, format };
}

/**
 * Translate a PIN block from one key to another (terminal PIN key -> zone PIN
 * key), optionally changing the block format. The clear block is zeroised
 * immediately after re-encryption.
 */
export function translatePinBlock(args: {
  pinBlock: Buffer;
  fromKey: Buffer;
  toKey: Buffer;
  pan: string;
  toFormat?: PinBlockFormat;
  toPan?: string;
}): Buffer {
  const clear = tdesDecryptEcb(args.fromKey, args.pinBlock);
  try {
    const { pin } = decodePinBlock(clear, args.pan);
    const target = encodePinBlock(pin, args.toPan ?? args.pan, args.toFormat ?? '0');
    try {
      return tdesEncryptEcb(args.toKey, target);
    } finally {
      target.fill(0);
    }
  } finally {
    clear.fill(0);
  }
}

/**
 * Check that a block decrypts to well-formed PIN material under the given key.
 * This proves the key is right; it does not and cannot verify the PIN itself.
 */
export function verifyPinBlockIntegrity(pinBlock: Buffer, key: Buffer, pan: string): boolean {
  const clear = tdesDecryptEcb(key, pinBlock);
  try {
    decodePinBlock(clear, pan);
    return true;
  } catch {
    return false;
  } finally {
    clear.fill(0);
  }
}
