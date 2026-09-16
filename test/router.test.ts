import { describe, expect, it } from 'vitest';
import { Router, withinRange } from '../src/core/router.js';
import type { BinRoute } from '../src/store/types.js';

function route(partial: Partial<BinRoute>): BinRoute {
  return {
    id: partial.id ?? 'r1',
    bin_low: partial.bin_low ?? '4',
    bin_high: partial.bin_high ?? '4',
    scheme: partial.scheme ?? null,
    currency: partial.currency ?? null,
    acquirer_pk: partial.acquirer_pk ?? 'acq-1',
    priority: partial.priority ?? 100,
    enabled: true,
  };
}

function routerWith(routes: BinRoute[]): Router {
  const router = new Router();
  (router as unknown as { routes: BinRoute[] }).routes = routes;
  return router;
}

describe('BIN range matching', () => {
  it('matches on the leading digits', () => {
    expect(withinRange('4111111111111111', '4', '4')).toBe(true);
    expect(withinRange('5111111111111111', '4', '4')).toBe(false);
    expect(withinRange('5312345678901234', '51', '55')).toBe(true);
    expect(withinRange('5612345678901234', '51', '55')).toBe(false);
  });

  it('handles six-digit ranges', () => {
    expect(withinRange('402360123456789', '402300', '402400')).toBe(true);
    expect(withinRange('402500123456789', '402300', '402400')).toBe(false);
  });

  it('rejects a PAN shorter than the range width', () => {
    expect(withinRange('4023', '402300', '402400')).toBe(false);
  });
});

describe('route selection', () => {
  it('returns candidates ordered by priority, most specific first', () => {
    const router = routerWith([
      route({ id: 'catch-all', bin_low: '0', bin_high: '9', acquirer_pk: 'fallback', priority: 900 }),
      route({ id: 'visa-primary', bin_low: '4', bin_high: '4', acquirer_pk: 'primary', priority: 10 }),
      route({ id: 'visa-backup', bin_low: '4', bin_high: '4', acquirer_pk: 'backup', priority: 20 }),
    ]);
    expect(router.candidates('4111111111111111', '818').map((c) => c.acquirerPk))
      .toEqual(['primary', 'backup', 'fallback']);
  });

  it('honours the currency qualifier', () => {
    const router = routerWith([
      route({ id: 'egp', currency: '818', acquirer_pk: 'egp-acq', priority: 10 }),
      route({ id: 'usd', currency: '840', acquirer_pk: 'usd-acq', priority: 10 }),
    ]);
    expect(router.candidates('4111111111111111', '840').map((c) => c.acquirerPk)).toEqual(['usd-acq']);
  });

  it('honours the scheme qualifier', () => {
    const router = routerWith([
      route({ id: 'visa', bin_low: '0', bin_high: '9', scheme: 'VISA', acquirer_pk: 'visa-acq' }),
      route({ id: 'mc', bin_low: '0', bin_high: '9', scheme: 'MASTERCARD', acquirer_pk: 'mc-acq' }),
    ]);
    expect(router.candidates('5500005555555559', '818').map((c) => c.acquirerPk)).toEqual(['mc-acq']);
  });

  it('throws a routing error when nothing matches', () => {
    const router = routerWith([route({ bin_low: '4', bin_high: '4' })]);
    expect(router.candidates('5500005555555559', '818')).toEqual([]);
    expect(() => router.resolve('5500005555555559', '818')).toThrow(/No BIN route/);
  });
});
