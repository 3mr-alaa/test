import { routesRepo } from '../store/repositories/acquirers.js';
import { logger } from '../observability/logger.js';
import { errors } from '../util/errors.js';
import { detectScheme } from '../util/pan.js';
import type { BinRoute } from '../store/types.js';

export interface RouteCandidate {
  acquirerPk: string;
  routeId: string;
  priority: number;
}

/**
 * BIN routing table, cached in memory and refreshed periodically.
 *
 * A route matches when the leading digits of the PAN fall inside [bin_low,
 * bin_high] — compared as fixed-width strings so 4[00-99] style ranges work —
 * and the optional scheme/currency qualifiers agree. Candidates come back
 * ordered by priority so the caller can fail over to the next acquirer when the
 * first one is unreachable.
 */
export class Router {
  private routes: BinRoute[] = [];
  private loadedAt = 0;
  private refreshTimer?: NodeJS.Timeout;

  constructor(private readonly refreshIntervalMs = 60_000) {}

  async load(): Promise<void> {
    this.routes = await routesRepo.listEnabled();
    this.loadedAt = Date.now();
    logger().info({ routes: this.routes.length }, 'routing table loaded');
  }

  startAutoRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      this.load().catch((err) => logger().error({ err }, 'routing table refresh failed'));
    }, this.refreshIntervalMs);
    this.refreshTimer.unref();
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  get size(): number { return this.routes.length; }
  get age(): number { return Date.now() - this.loadedAt; }

  /** All acquirers that can carry this card, best first. */
  candidates(pan: string, currency: string): RouteCandidate[] {
    const scheme = detectScheme(pan);
    const matches = this.routes.filter((route) => {
      if (route.currency && route.currency !== currency) return false;
      if (route.scheme && route.scheme !== scheme) return false;
      return withinRange(pan, route.bin_low, route.bin_high);
    });

    matches.sort((a, b) =>
      a.priority - b.priority || b.bin_low.length - a.bin_low.length);

    return matches.map((route) => ({
      acquirerPk: route.acquirer_pk,
      routeId: route.id,
      priority: route.priority,
    }));
  }

  resolve(pan: string, currency: string): RouteCandidate {
    const [first] = this.candidates(pan, currency);
    if (!first) throw errors.noRoute(`No BIN route for ${pan.slice(0, 6)}****, currency ${currency}`);
    return first;
  }
}

export function withinRange(pan: string, low: string, high: string): boolean {
  const width = low.length;
  if (width === 0 || pan.length < width) return false;
  const prefix = pan.slice(0, width);
  return prefix >= low && prefix <= high;
}
