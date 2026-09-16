import { CircuitBreaker } from '../core/circuit-breaker.js';
import { acquirersRepo } from '../store/repositories/acquirers.js';
import { logger } from '../observability/logger.js';
import { errors } from '../util/errors.js';
import { acquirerDuration } from '../observability/metrics.js';
import { HttpConnector } from './http.js';
import { IsoConnector } from './iso8583.js';
import { SimulatorConnector } from './simulator.js';
import type { AcquirerConnector, AcquirerRequest, AcquirerResponse } from './types.js';
import type { Acquirer } from '../store/types.js';

/** Reject with a timeout error if the promise has not settled in time. */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, acquirerCode: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(errors.acquirerTimeout(`Acquirer ${acquirerCode} exceeded ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface Entry {
  acquirer: Acquirer;
  connector: AcquirerConnector;
  breaker: CircuitBreaker;
}

/**
 * Owns the live connector instances, one per configured acquirer, together with
 * their circuit breakers. Definitions come from the database so acquirers can be
 * added or disabled without redeploying.
 */
export class AcquirerRegistry {
  private entries = new Map<string, Entry>();

  async load(): Promise<void> {
    const acquirers = await acquirersRepo.listEnabled();
    const seen = new Set<string>();

    for (const acquirer of acquirers) {
      seen.add(acquirer.id);
      const existing = this.entries.get(acquirer.id);
      if (existing && JSON.stringify(existing.acquirer.config) === JSON.stringify(acquirer.config)
          && existing.acquirer.connector === acquirer.connector) {
        existing.acquirer = acquirer;
        continue;
      }
      if (existing) await existing.connector.stop?.();

      const connector = this.build(acquirer);
      await connector.start?.();
      this.entries.set(acquirer.id, {
        acquirer,
        connector,
        breaker: new CircuitBreaker(acquirer.code, {
          failureThreshold: Number((acquirer.config as any)?.failureThreshold ?? 5),
          resetTimeoutMs: Number((acquirer.config as any)?.circuitResetMs ?? 30_000),
        }),
      });
      logger().info({ acquirer: acquirer.code, connector: acquirer.connector }, 'acquirer connector ready');
    }

    for (const [id, entry] of this.entries) {
      if (!seen.has(id)) {
        await entry.connector.stop?.();
        this.entries.delete(id);
        logger().info({ acquirer: entry.acquirer.code }, 'acquirer connector removed');
      }
    }
  }

  private build(acquirer: Acquirer): AcquirerConnector {
    switch (acquirer.connector) {
      case 'iso8583': return new IsoConnector(acquirer.code, acquirer.name, acquirer.config);
      case 'http': return new HttpConnector(acquirer.code, acquirer.name, acquirer.config);
      case 'simulator': return new SimulatorConnector(acquirer.code, acquirer.config);
      default: throw new Error(`Unsupported connector type: ${acquirer.connector}`);
    }
  }

  get(acquirerPk: string): Entry | undefined {
    return this.entries.get(acquirerPk);
  }

  getByCode(code: string): Entry | undefined {
    for (const entry of this.entries.values()) if (entry.acquirer.code === code) return entry;
    return undefined;
  }

  list(): Entry[] {
    return [...this.entries.values()];
  }

  /** Send through the breaker, recording latency and health transitions. */
  async dispatch(
    acquirerPk: string,
    request: AcquirerRequest,
    mode: 'send' | 'reverse' = 'send',
  ): Promise<AcquirerResponse> {
    const entry = this.entries.get(acquirerPk);
    if (!entry) throw errors.noRoute('Acquirer is not available on this node');
    if (!entry.breaker.canAttempt()) {
      throw errors.acquirerUnavailable(`Acquirer ${entry.acquirer.code} circuit is open`);
    }

    const stopTimer = acquirerDuration.startTimer({ acquirer: entry.acquirer.code });
    try {
      // Belt and braces: connectors enforce their own deadline, but the switch
      // never lets a terminal wait longer than the acquirer's configured timeout
      // no matter how a connector misbehaves.
      const response = await withDeadline(
        mode === 'send' ? entry.connector.send(request) : entry.connector.reverse(request),
        entry.acquirer.timeout_ms,
        entry.acquirer.code,
      );
      entry.breaker.onSuccess();
      stopTimer({ outcome: 'ok' });
      return response;
    } catch (err) {
      entry.breaker.onFailure();
      stopTimer({ outcome: 'error' });
      throw err;
    }
  }

  async health(): Promise<Record<string, { connector: string; healthy: boolean; circuit: string }>> {
    const out: Record<string, { connector: string; healthy: boolean; circuit: string }> = {};
    await Promise.all(this.list().map(async (entry) => {
      out[entry.acquirer.code] = {
        connector: entry.acquirer.connector,
        healthy: await entry.connector.isHealthy().catch(() => false),
        circuit: entry.breaker.currentState(),
      };
    }));
    return out;
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.list().map((entry) => entry.connector.stop?.()));
    this.entries.clear();
  }
}
