import type { Processor } from './processor.js';
import { txnRepo } from '../store/repositories/transactions.js';
import { logger } from '../observability/logger.js';
import { reversalsPending, reversalsTotal } from '../observability/metrics.js';

/**
 * Delivers queued reversals to acquirers.
 *
 * Any transaction whose outcome is unknown (acquirer timeout, link drop, void
 * that could not be delivered inline) leaves a PENDING reversal behind. This
 * worker drains that queue with exponential backoff until the acquirer
 * acknowledges — that guarantee is what stops a customer being charged for a
 * transaction the POS never completed.
 */
export class ReversalWorker {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(
    private readonly processor: Processor,
    private readonly opts: { intervalMs: number; batchSize?: number },
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs);
    this.timer.unref();
    logger().info({ intervalMs: this.opts.intervalMs }, 'reversal worker started');
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const due = await txnRepo.claimDueReversals(this.opts.batchSize ?? 25);
      for (const txn of due) {
        const reason = txn.reversal_reason ?? 'UNKNOWN';
        try {
          const delivered = await this.processor.deliverReversal(txn);
          reversalsTotal.inc({ reason, outcome: delivered ? 'delivered' : 'retry' });
        } catch (err) {
          reversalsTotal.inc({ reason, outcome: 'error' });
          logger().error({ err, txnId: txn.id }, 'reversal delivery threw');
        }
      }
      reversalsPending.set(await txnRepo.countPendingReversals());
    } catch (err) {
      logger().error({ err }, 'reversal worker tick failed');
    } finally {
      this.running = false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Let an in-flight tick finish so a reversal is never abandoned mid-send.
    for (let i = 0; i < 50 && this.running; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
