import { describe, expect, it } from 'vitest';
import { buildAdditionalAmount, classify, decodeTlv, encodeTlv, parseAdditionalAmount } from '../src/net/iso-handler.js';
import { CircuitBreaker } from '../src/core/circuit-breaker.js';
import { describe as describeCode, isApproved, requiresReversal } from '../src/core/response-codes.js';

describe('transaction classification', () => {
  it('maps processing codes onto transaction types', () => {
    expect(classify('0200', '000000')).toBe('PURCHASE');
    expect(classify('0200', '090000')).toBe('PURCHASE_CASHBACK');
    expect(classify('0200', '200000')).toBe('REFUND');
    expect(classify('0200', '020000')).toBe('VOID');
    expect(classify('0200', '310000')).toBe('BALANCE_INQUIRY');
    expect(classify('0100', '030000')).toBe('PREAUTH');
    expect(classify('0220', '000000')).toBe('CAPTURE');
    expect(classify('0400', '000000')).toBe('REVERSAL');
    expect(classify('0500', '920000')).toBe('SETTLEMENT');
  });

  it('rejects an unknown processing code', () => {
    expect(() => classify('0200', '770000')).toThrow(/Unsupported processing code/);
  });
});

describe('DE 54 additional amounts', () => {
  it('round-trips a cashback amount', () => {
    const field = buildAdditionalAmount('818', 5_000);
    expect(field).toHaveLength(20);
    expect(parseAdditionalAmount(field)).toBe(5_000);
  });
  it('returns zero for a missing or short field', () => {
    expect(parseAdditionalAmount(undefined)).toBe(0);
    expect(parseAdditionalAmount('0040818')).toBe(0);
  });
});

describe('DE 48 TLV', () => {
  it('round-trips key exchange data', () => {
    const encoded = encodeTlv({ TP: 'AABB', TC: 'A1B2C3', MK: '112233' });
    expect(encoded).toBe('TP004AABBTC006A1B2C3MK006112233');
    expect(decodeTlv(encoded)).toEqual({ TP: 'AABB', TC: 'A1B2C3', MK: '112233' });
  });
  it('stops cleanly on truncated data instead of looping', () => {
    expect(decodeTlv('TP009AA')).toEqual({});
  });
});

describe('response codes', () => {
  it('knows which codes are approvals', () => {
    expect(isApproved('00')).toBe(true);
    expect(isApproved('10')).toBe(true);
    expect(isApproved('05')).toBe(false);
    expect(isApproved(null)).toBe(false);
  });
  it('requires a reversal only when the outcome is unknown', () => {
    expect(requiresReversal('68')).toBe(true);
    expect(requiresReversal('91')).toBe(true);
    expect(requiresReversal(null)).toBe(true);
    expect(requiresReversal('51')).toBe(false);
    expect(requiresReversal('00')).toBe(false);
  });
  it('describes codes for the receipt', () => {
    expect(describeCode('51')).toBe('Insufficient funds');
    expect(describeCode('XX')).toBe('Declined (XX)');
  });
});

describe('circuit breaker', () => {
  it('opens after the failure threshold and fails fast', () => {
    const breaker = new CircuitBreaker('test', { failureThreshold: 3, resetTimeoutMs: 10_000 });
    expect(breaker.canAttempt()).toBe(true);
    breaker.onFailure(); breaker.onFailure();
    expect(breaker.currentState()).toBe('closed');
    breaker.onFailure();
    expect(breaker.currentState()).toBe('open');
    expect(breaker.canAttempt()).toBe(false);
  });

  it('probes after the reset timeout and closes on sustained success', async () => {
    const breaker = new CircuitBreaker('test2', { failureThreshold: 1, successThreshold: 2, resetTimeoutMs: 20 });
    breaker.onFailure();
    expect(breaker.canAttempt()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(breaker.canAttempt()).toBe(true);
    expect(breaker.currentState()).toBe('half-open');
    breaker.onSuccess();
    expect(breaker.currentState()).toBe('half-open');
    breaker.onSuccess();
    expect(breaker.currentState()).toBe('closed');
  });

  it('reopens immediately when the probe fails', async () => {
    const breaker = new CircuitBreaker('test3', { failureThreshold: 1, resetTimeoutMs: 20 });
    breaker.onFailure();
    await new Promise((resolve) => setTimeout(resolve, 30));
    breaker.canAttempt();
    breaker.onFailure();
    expect(breaker.currentState()).toBe('open');
  });
});
