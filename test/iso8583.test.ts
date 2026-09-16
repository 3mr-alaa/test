import { describe, expect, it } from 'vitest';
import { IsoMessage } from '../src/iso8583/message.js';
import { macInput, packMessage, unpackMessage } from '../src/iso8583/codec.js';
import { bitmapHexToFields, fieldsToBitmapHex } from '../src/iso8583/bitmap.js';
import { responseMti } from '../src/iso8583/spec.js';
import { SwitchError } from '../src/util/errors.js';

describe('bitmap', () => {
  it('round-trips a primary-only bitmap', () => {
    const fields = [2, 3, 4, 7, 11, 41, 49];
    const hex = fieldsToBitmapHex(fields);
    expect(hex).toHaveLength(16);
    expect(bitmapHexToFields(hex)).toEqual(fields);
  });

  it('sets bit 1 and emits a secondary bitmap when a field above 64 is present', () => {
    const hex = fieldsToBitmapHex([2, 4, 128]);
    expect(hex).toHaveLength(32);
    expect(Number.parseInt(hex[0]!, 16) & 0x8).toBe(0x8);
    expect(bitmapHexToFields(hex)).toEqual([2, 4, 128]);
  });
});

describe('codec', () => {
  const message = new IsoMessage('0200', {
    2: '4111111111111111',
    3: '000000',
    4: '000000010000',
    7: '0916120000',
    11: '000123',
    12: '120000',
    13: '0916',
    22: '051',
    41: 'TERM0001',
    42: 'MERCH0000000001',
    49: '818',
    52: 'A1B2C3D4E5F60718',
  });

  it('packs and unpacks without losing a field', () => {
    const packed = packMessage(message);
    const parsed = unpackMessage(packed);
    expect(parsed.mti).toBe('0200');
    expect(parsed.get(2)).toBe('4111111111111111');
    expect(parsed.get(4)).toBe('000000010000');
    expect(parsed.get(41)).toBe('TERM0001');
    expect(parsed.get(52)).toBe('A1B2C3D4E5F60718');
  });

  it('encodes LLVAR lengths as ASCII digits', () => {
    const packed = packMessage(message).toString('ascii');
    expect(packed.slice(0, 4)).toBe('0200');
    // MTI(4) + bitmap(16) then DE2 length prefix "16"
    expect(packed.slice(20, 22)).toBe('16');
    expect(packed.slice(22, 38)).toBe('4111111111111111');
  });

  it('pads fixed numeric fields on the left', () => {
    const packed = packMessage(new IsoMessage('0200', { 4: '5000', 11: '7' }));
    const parsed = unpackMessage(packed);
    expect(parsed.get(4)).toBe('000000005000');
    expect(parsed.get(11)).toBe('000007');
  });

  it('rejects a truncated message', () => {
    const packed = packMessage(message);
    expect(() => unpackMessage(packed.subarray(0, packed.length - 5))).toThrow(SwitchError);
  });

  it('rejects trailing rubbish after the last field', () => {
    const packed = Buffer.concat([packMessage(message), Buffer.from('XX')]);
    expect(() => unpackMessage(packed)).toThrow(/Trailing data/);
  });

  it('rejects a non-numeric value in a numeric field', () => {
    expect(() => packMessage(new IsoMessage('0200', { 4: '00000001000X' }))).toThrow(/numeric/);
  });

  it('rejects an unknown data element', () => {
    expect(() => new IsoMessage('0200').set(999, 'x')).toThrow(/not defined/);
  });

  it('excludes the MAC element from the MAC input', () => {
    const withMac = message.clone().set(128, '1122334455667788');
    expect(macInput(withMac).equals(packMessage(message))).toBe(true);
  });
});

describe('message', () => {
  it('derives the response MTI', () => {
    expect(responseMti('0200')).toBe('0210');
    expect(responseMti('0800')).toBe('0810');
    expect(responseMti('0400')).toBe('0410');
  });

  it('builds a response that echoes the required elements and drops card data', () => {
    const response = new IsoMessage('0200', {
      2: '4111111111111111', 4: '000000010000', 11: '000123', 41: 'TERM0001', 52: 'A1B2C3D4E5F60718',
    }).toResponse('00');
    expect(response.mti).toBe('0210');
    expect(response.get(39)).toBe('00');
    expect(response.get(11)).toBe('000123');
    expect(response.get(52)).toBeUndefined();
  });

  it('masks the PAN and redacts secrets in the log projection', () => {
    const safe = new IsoMessage('0200', { 2: '4111111111111111', 52: 'A1B2C3D4E5F60718' }).toSafeObject();
    expect(safe['2']).toBe('411111******1111');
    expect(safe['52']).toMatch(/^\[REDACTED/);
  });
});
