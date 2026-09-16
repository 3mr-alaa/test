import { describe, expect, it } from 'vitest';
import { detectScheme, isExpired, luhnCheck, maskPan, parseTrack2 } from '../src/util/pan.js';

describe('luhn', () => {
  it('accepts valid PANs', () => {
    expect(luhnCheck('4111111111111111')).toBe(true);
    expect(luhnCheck('5500005555555559')).toBe(true);
    expect(luhnCheck('378282246310005')).toBe(true);
  });
  it('rejects mistyped PANs and non-digits', () => {
    expect(luhnCheck('4111111111111112')).toBe(false);
    expect(luhnCheck('41111111111111a1')).toBe(false);
    expect(luhnCheck('123')).toBe(false);
  });
});

describe('masking', () => {
  it('keeps the first six and last four digits', () => {
    expect(maskPan('4111111111111111')).toBe('411111******1111');
    expect(maskPan('378282246310005')).toBe('378282*****0005');
  });
});

describe('scheme detection', () => {
  it('recognises the major schemes', () => {
    expect(detectScheme('4111111111111111')).toBe('VISA');
    expect(detectScheme('5500005555555559')).toBe('MASTERCARD');
    expect(detectScheme('378282246310005')).toBe('AMEX');
    expect(detectScheme('6221260000000000')).toBe('UNIONPAY');
    expect(detectScheme('5078030000000000')).toBe('MEEZA');
  });
});

describe('track 2', () => {
  it('parses PAN, expiry and service code', () => {
    expect(parseTrack2('4111111111111111=2512101000000000')).toEqual({
      pan: '4111111111111111', expiry: '2512', serviceCode: '101',
    });
  });
  it('accepts the D separator and sentinels', () => {
    expect(parseTrack2(';4111111111111111D2512101?').pan).toBe('4111111111111111');
  });
  it('rejects malformed tracks', () => {
    expect(() => parseTrack2('not-a-track')).toThrow(/Malformed/);
  });
});

describe('expiry', () => {
  const now = new Date('2026-09-16T00:00:00Z');
  it('treats the stated month as valid through its last day', () => {
    expect(isExpired('2609', now)).toBe(false);
    expect(isExpired('2608', now)).toBe(true);
    expect(isExpired('2701', now)).toBe(false);
  });
  it('treats garbage as expired', () => {
    expect(isExpired('9999', now)).toBe(true);
    expect(isExpired('abcd', now)).toBe(true);
  });
});
