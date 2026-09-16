import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateAdmin } from '../middleware/auth.js';
import { acquirersRepo, routesRepo } from '../../store/repositories/acquirers.js';
import { merchantsRepo, terminalsRepo } from '../../store/repositories/terminals.js';
import { auditRepo } from '../../store/repositories/audit.js';
import { txnRepo } from '../../store/repositories/transactions.js';
import { errors } from '../../util/errors.js';
import { generateApiKey, generateSecret } from '../../util/id.js';

const merchantSchema = z.object({
  merchantId: z.string().min(1).max(15),
  name: z.string().min(1).max(100),
  mcc: z.string().regex(/^\d{4}$/).optional(),
  city: z.string().max(40).optional(),
  currency: z.string().regex(/^\d{3}$/).optional(),
  countryCode: z.string().regex(/^\d{3}$/).optional(),
});

const terminalSchema = z.object({
  terminalId: z.string().min(1).max(8),
  merchantId: z.string().min(1).max(15),
  serialNumber: z.string().max(40).optional(),
  requireMac: z.boolean().optional(),
  requirePin: z.boolean().optional(),
  maxAmountMinor: z.number().int().positive().optional(),
  allowedCidrs: z.array(z.string()).optional(),
  capabilities: z.record(z.unknown()).optional(),
});

const acquirerSchema = z.object({
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(60),
  connector: z.enum(['iso8583', 'http', 'simulator']),
  config: z.record(z.unknown()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
});

const routeSchema = z.object({
  binLow: z.string().regex(/^\d{1,19}$/),
  binHigh: z.string().regex(/^\d{1,19}$/),
  acquirerCode: z.string().min(1),
  scheme: z.string().optional(),
  currency: z.string().regex(/^\d{3}$/).optional(),
  priority: z.number().int().min(0).max(1000).optional(),
});

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw errors.formatError('Request validation failed', result.error.issues.map((i) => ({
      field: i.path.join('.'), message: i.message,
    })));
  }
  return result.data;
}

/**
 * Administrative surface: merchant/terminal onboarding, acquirer and routing
 * configuration, key ceremony. Guarded by ADMIN_API_KEY and fully audited —
 * deploy it on an internal listener or behind mTLS, never on the public edge.
 */
export async function adminRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;

  app.addHook('preHandler', async (request) => {
    await authenticateAdmin(ctx, request);
  });

  // ---- merchants -----------------------------------------------------------
  app.post('/merchants', async (request, reply) => {
    const input = parse(merchantSchema, request.body);
    const merchant = await merchantsRepo.create(input);
    await auditRepo.record({
      actor: 'admin', action: 'merchant.create', entity: 'merchant',
      entityId: merchant.merchant_id, ip: request.ip,
    });
    return reply.code(201).send(merchant);
  });

  app.get('/merchants', async (request, reply) => {
    const query = request.query as { limit?: string; offset?: string };
    return reply.send({
      items: await merchantsRepo.list(Math.min(Number(query.limit ?? 50), 200), Number(query.offset ?? 0)),
    });
  });

  // ---- terminals -----------------------------------------------------------
  app.post('/terminals', async (request, reply) => {
    const input = parse(terminalSchema, request.body);
    const merchant = await merchantsRepo.findByMerchantId(input.merchantId);
    if (!merchant) throw errors.notFound(`Merchant ${input.merchantId} does not exist`);

    // Credentials are shown once, at creation, and only their derivatives are stored.
    const apiKey = generateApiKey();
    const hmacSecret = generateSecret(32);

    const terminal = await terminalsRepo.create({
      terminalId: input.terminalId,
      merchantPk: merchant.id,
      serialNumber: input.serialNumber,
      apiKeyIndex: ctx.crypto.blindIndex(apiKey, 'api-key'),
      hmacSecretEnc: ctx.crypto.encrypt(hmacSecret, 'terminal-hmac'),
      capabilities: input.capabilities,
      allowedCidrs: input.allowedCidrs,
      requireMac: input.requireMac,
      requirePin: input.requirePin,
      maxAmountMinor: input.maxAmountMinor,
    });

    await auditRepo.record({
      actor: 'admin', action: 'terminal.create', entity: 'terminal',
      entityId: terminal.terminal_id, ip: request.ip,
    });

    return reply.code(201).send({
      terminalId: terminal.terminal_id,
      merchantId: merchant.merchant_id,
      credentials: {
        apiKey,
        hmacSecret,
        note: 'Store these now — the switch keeps only a keyed index and an encrypted copy.',
      },
    });
  });

  app.get('/terminals', async (request, reply) => {
    const query = request.query as { limit?: string; offset?: string };
    const items = await terminalsRepo.list(Math.min(Number(query.limit ?? 50), 200), Number(query.offset ?? 0));
    return reply.send({
      items: items.map((t) => ({
        terminalId: t.terminal_id,
        merchantId: t.merchant.merchant_id,
        status: t.status,
        requireMac: t.require_mac,
        requirePin: t.require_pin,
        maxAmountMinor: t.max_amount_minor,
        currentBatch: t.current_batch,
      })),
    });
  });

  app.post('/terminals/:terminalId/status', async (request, reply) => {
    const { terminalId } = request.params as { terminalId: string };
    const { status } = parse(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'DECOMMISSIONED']) }), request.body);
    await terminalsRepo.setStatus(terminalId, status);
    await auditRepo.record({
      actor: 'admin', action: 'terminal.status', entity: 'terminal',
      entityId: terminalId, detail: { status }, ip: request.ip,
    });
    return reply.send({ terminalId, status });
  });

  // ---- key ceremony --------------------------------------------------------
  app.post('/terminals/:terminalId/keys/tmk', async (request, reply) => {
    const { terminalId } = request.params as { terminalId: string };
    const terminal = await terminalsRepo.findByTerminalId(terminalId);
    if (!terminal) throw errors.notFound('Terminal not found');

    const body = parse(z.object({ components: z.array(z.string()).optional() }), request.body ?? {});
    const result = body.components?.length
      ? await ctx.keyService.importTmkComponents(terminal, body.components, 'admin')
      : await ctx.keyService.installTmk(terminal, 'admin');
    return reply.send({ terminalId, keyType: 'TMK', kcv: result.kcv });
  });

  // ---- acquirers and routing ----------------------------------------------
  app.post('/acquirers', async (request, reply) => {
    const input = parse(acquirerSchema, request.body);
    const acquirer = await acquirersRepo.upsert(input);
    await ctx.registry.load();
    await auditRepo.record({
      actor: 'admin', action: 'acquirer.upsert', entity: 'acquirer', entityId: acquirer.code, ip: request.ip,
    });
    return reply.code(201).send({ ...acquirer, config: '[hidden]' });
  });

  app.get('/acquirers', async (_request, reply) => {
    const acquirers = await acquirersRepo.listAll();
    const health = await ctx.registry.health();
    return reply.send({
      items: acquirers.map((a) => ({
        code: a.code, name: a.name, connector: a.connector,
        enabled: a.enabled, timeoutMs: a.timeout_ms, ...health[a.code],
      })),
    });
  });

  app.post('/routes', async (request, reply) => {
    const input = parse(routeSchema, request.body);
    if (input.binLow.length !== input.binHigh.length) {
      throw errors.formatError('binLow and binHigh must have the same number of digits');
    }
    if (input.binLow > input.binHigh) throw errors.formatError('binLow must not exceed binHigh');

    const acquirer = await acquirersRepo.findByCode(input.acquirerCode);
    if (!acquirer) throw errors.notFound(`Acquirer ${input.acquirerCode} does not exist`);

    const route = await routesRepo.create({
      binLow: input.binLow, binHigh: input.binHigh, acquirerPk: acquirer.id,
      scheme: input.scheme ?? null, currency: input.currency ?? null, priority: input.priority,
    });
    await ctx.router.load();
    await auditRepo.record({
      actor: 'admin', action: 'route.create', entity: 'route', entityId: route.id,
      detail: { bin: `${input.binLow}-${input.binHigh}`, acquirer: input.acquirerCode }, ip: request.ip,
    });
    return reply.code(201).send(route);
  });

  app.get('/routes', async (_request, reply) => {
    return reply.send({ items: await routesRepo.listEnabled() });
  });

  app.delete('/routes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await routesRepo.delete(id);
    await ctx.router.load();
    await auditRepo.record({ actor: 'admin', action: 'route.delete', entity: 'route', entityId: id, ip: request.ip });
    return reply.code(204).send();
  });

  // ---- operations ----------------------------------------------------------
  app.get('/transactions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const txn = /^[0-9a-f-]{36}$/i.test(id) ? await txnRepo.findById(id) : await txnRepo.findByRrn(id);
    if (!txn) throw errors.notFound('Transaction not found');
    return reply.send(txn);
  });

  app.get('/reversals/pending', async (_request, reply) => {
    return reply.send({ pending: await txnRepo.countPendingReversals() });
  });
}
