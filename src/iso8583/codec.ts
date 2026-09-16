import { bitmapHexToFields, fieldsToBitmapHex, hasSecondaryBitmap } from './bitmap.js';
import { IsoMessage } from './message.js';
import { type FieldSpec, fieldSpec, isDefinedField } from './spec.js';
import { errors } from '../util/errors.js';

const LENGTH_DIGITS: Record<FieldSpec['lengthType'], number> = { fixed: 0, llvar: 2, lllvar: 3 };

function validateContent(spec: FieldSpec, value: string): void {
  switch (spec.type) {
    case 'n':
      if (!/^\d*$/.test(value)) throw errors.formatError(`Field ${spec.id} (${spec.name}) must be numeric`);
      break;
    case 'z':
      if (!/^[0-9A-Za-z=D^ ]*$/.test(value)) {
        throw errors.formatError(`Field ${spec.id} (${spec.name}) contains invalid track characters`);
      }
      break;
    case 'b':
      if (!/^[0-9A-Fa-f]*$/.test(value)) {
        throw errors.formatError(`Field ${spec.id} (${spec.name}) must be hex`);
      }
      break;
    case 'an':
      if (!/^[0-9A-Za-z ]*$/.test(value)) {
        throw errors.formatError(`Field ${spec.id} (${spec.name}) must be alphanumeric`);
      }
      break;
    case 'ans':
      // Printable ASCII only; control characters would break the framing.
      if (/[\x00-\x1f\x7f]/.test(value)) {
        throw errors.formatError(`Field ${spec.id} (${spec.name}) contains control characters`);
      }
      break;
  }
}

/** Length as transmitted: binary fields travel as hex so they occupy 2 chars per byte. */
function wireLength(spec: FieldSpec): number {
  return spec.type === 'b' ? Math.ceil(spec.length / 8) * 2 : spec.length;
}

function encodeField(spec: FieldSpec, rawValue: string): string {
  let value = rawValue;
  if (spec.type === 'b') value = value.toUpperCase();
  validateContent(spec, value);

  if (spec.lengthType === 'fixed') {
    const target = wireLength(spec);
    if (value.length > target) {
      throw errors.formatError(`Field ${spec.id} (${spec.name}) is longer than ${target}`);
    }
    return spec.type === 'n'
      ? value.padStart(target, '0')
      : value.padEnd(target, spec.type === 'b' ? '0' : ' ');
  }

  const digits = LENGTH_DIGITS[spec.lengthType];
  const max = wireLength(spec);
  if (value.length > max) {
    throw errors.formatError(`Field ${spec.id} (${spec.name}) exceeds max length ${max}`);
  }
  return String(value.length).padStart(digits, '0') + value;
}

export function packMessage(message: IsoMessage): Buffer {
  if (!/^\d{4}$/.test(message.mti)) throw errors.formatError(`Invalid MTI: ${message.mti}`);
  const ids = message.fieldIds();
  let body = '';
  for (const id of ids) {
    const spec = fieldSpec(id);
    body += encodeField(spec, message.get(id)!);
  }
  return Buffer.from(message.mti + fieldsToBitmapHex(ids) + body, 'ascii');
}

export function unpackMessage(buffer: Buffer): IsoMessage {
  const raw = buffer.toString('ascii');
  if (raw.length < 4 + 16) throw errors.formatError('Message shorter than MTI + primary bitmap');

  const mti = raw.slice(0, 4);
  if (!/^\d{4}$/.test(mti)) throw errors.formatError(`Invalid MTI: ${JSON.stringify(mti)}`);

  const primary = raw.slice(4, 20);
  if (!/^[0-9A-Fa-f]{16}$/.test(primary)) throw errors.formatError('Invalid primary bitmap');

  let cursor = 20;
  let bitmapHex = primary;
  if (hasSecondaryBitmap(primary)) {
    const secondary = raw.slice(20, 36);
    if (!/^[0-9A-Fa-f]{16}$/.test(secondary)) throw errors.formatError('Invalid secondary bitmap');
    bitmapHex += secondary;
    cursor = 36;
  }

  const message = new IsoMessage(mti);
  for (const id of bitmapHexToFields(bitmapHex)) {
    if (!isDefinedField(id)) {
      throw errors.formatError(`Bitmap requests undefined field ${id}`);
    }
    const spec = fieldSpec(id);
    let value: string;

    if (spec.lengthType === 'fixed') {
      const length = wireLength(spec);
      if (cursor + length > raw.length) {
        throw errors.formatError(`Truncated message while reading field ${id}`);
      }
      value = raw.slice(cursor, cursor + length);
      cursor += length;
    } else {
      const digits = LENGTH_DIGITS[spec.lengthType];
      if (cursor + digits > raw.length) {
        throw errors.formatError(`Truncated message while reading length of field ${id}`);
      }
      const lengthStr = raw.slice(cursor, cursor + digits);
      if (!/^\d+$/.test(lengthStr)) {
        throw errors.formatError(`Field ${id} has a non-numeric length prefix`);
      }
      const length = Number(lengthStr);
      if (length > wireLength(spec)) {
        throw errors.formatError(`Field ${id} declares length ${length} over max ${wireLength(spec)}`);
      }
      cursor += digits;
      if (cursor + length > raw.length) {
        throw errors.formatError(`Truncated message while reading field ${id}`);
      }
      value = raw.slice(cursor, cursor + length);
      cursor += length;
    }

    validateContent(spec, value);
    message.set(id, spec.type === 'n' && spec.lengthType === 'fixed' ? value : value.trimEnd());
  }

  if (cursor !== raw.length) {
    throw errors.formatError(`Trailing data after last field (${raw.length - cursor} bytes)`);
  }
  return message;
}

/**
 * Data used as the MAC input (ISO 9797-1): the message as packed, minus the MAC
 * element itself. Both peers must derive it the same way.
 */
export function macInput(message: IsoMessage): Buffer {
  const copy = message.clone();
  copy.unset(128);
  copy.unset(64);
  return packMessage(copy);
}
