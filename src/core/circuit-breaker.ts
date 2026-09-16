import { acquirerCircuitState } from '../observability/metrics.js';
import { logger } from '../observability/logger.js';

export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * Per-acquirer circuit breaker. When an acquirer starts failing, the switch
 * stops sending to it and fails fast (so terminals get a clean "try again"
 * instead of a 30-second hang), then probes for recovery.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failures = 0;
  private successes = 0;
  private openedAt = 0;

  constructor(
    private readonly name: string,
    private readonly opts: {
      failureThreshold?: number;
      successThreshold?: number;
      resetTimeoutMs?: number;
    } = {},
  ) {
    this.report();
  }

  private get failureThreshold() { return this.opts.failureThreshold ?? 5; }
  private get successThreshold() { return this.opts.successThreshold ?? 2; }
  private get resetTimeoutMs() { return this.opts.resetTimeoutMs ?? 30_000; }

  private report() {
    acquirerCircuitState.set(
      { acquirer: this.name },
      this.state === 'closed' ? 0 : this.state === 'half-open' ? 1 : 2,
    );
  }

  canAttempt(): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      if (Date.now() - this.openedAt >= this.resetTimeoutMs) {
        this.state = 'half-open';
        this.successes = 0;
        this.report();
        logger().info({ acquirer: this.name }, 'circuit breaker half-open, probing acquirer');
        return true;
      }
      return false;
    }
    return true; // half-open: let a probe through
  }

  onSuccess(): void {
    if (this.state === 'half-open') {
      this.successes++;
      if (this.successes >= this.successThreshold) {
        this.state = 'closed';
        this.failures = 0;
        logger().info({ acquirer: this.name }, 'circuit breaker closed, acquirer recovered');
      }
    } else {
      this.failures = 0;
    }
    this.report();
  }

  onFailure(): void {
    this.failures++;
    if (this.state === 'half-open' || this.failures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAt = Date.now();
      logger().warn({ acquirer: this.name, failures: this.failures }, 'circuit breaker opened');
    }
    this.report();
  }

  currentState(): CircuitState { return this.state; }
}
