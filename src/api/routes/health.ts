import type { FastifyInstance } from 'fastify';
import { db } from '../../store/db.js';
import { registry } from '../../observability/metrics.js';

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;
  const startedAt = Date.now();

  /** Liveness: the process is running. Never touches dependencies. */
  app.get('/healthz', async (_request, reply) =>
    reply.send({ status: 'ok', switchId: ctx.config.SWITCH_ID, uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000) }));

  /** Readiness: refuse traffic unless the dependencies a transaction needs are up. */
  app.get('/readyz', async (_request, reply) => {
    const checks: Record<string, boolean> = {};
    try {
      await db().query('SELECT 1');
      checks.database = true;
    } catch {
      checks.database = false;
    }
    checks.redis = await ctx.kv.ping();
    checks.routingTable = ctx.router.size > 0;
    checks.acquirers = ctx.registry.list().length > 0;
    checks.booted = ctx.isReady();

    const ready = Object.values(checks).every(Boolean);
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not-ready', checks });
  });

  app.get('/metrics', async (_request, reply) => {
    if (!ctx.config.METRICS_ENABLED) return reply.code(404).send();
    reply.header('content-type', registry.contentType);
    return reply.send(await registry.metrics());
  });

  app.get('/version', async (_request, reply) =>
    reply.send({
      name: 'payment-switch',
      switchId: ctx.config.SWITCH_ID,
      node: process.version,
      environment: ctx.config.NODE_ENV,
    }));
}
