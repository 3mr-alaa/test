import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticatePos } from '../middleware/auth.js';
import {
  balanceInquirySchema, captureSchema, preAuthSchema, purchaseSchema,
  refundSchema, reversalSchema, settlementSchema, voidSchema,
} from '../schemas.js';
import { errors } from '../../util/errors.js';
import type { SwitchRequest, SwitchResult } from '../../core/types.js';
import type { TxnType } from '../../store/types.js';
import { txnRepo } from '../../store/repositories/transactions.js';
import { terminalsRepo } from '../../store/repositories/terminals.js';
import { batchesRepo } from '../../store/repositories/batches.js';

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw errors.formatError('Request validation failed', result.error.issues.map((i) => ({
      field: i.path.join('.'), message: i.message,
    })));
  }
  return result.data;
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const value = request.headers['idempotency-key'];
  const key = Array.isArray(value) ? value[0] : value;
  if (key && key.length > 128) throw errors.formatError('Idempotency-Key must be at most 128 characters');
  return key;
}

/** Wire format returned to the POS. Amounts stay in minor units end to end. */
function present(result: SwitchResult) {
  return {
    transactionId: result.transactionId,
    rrn: result.rrn,
    stan: result.stan,
    approved: result.approved,
    responseCode: result.responseCode,
    responseMessage: result.responseMessage,
    authCode: result.authCode ?? null,
    amountMinor: result.amountMinor,
    currency: result.currency,
    cardMasked: result.panMasked ?? null,
    cardScheme: result.cardScheme ?? null,
    acquirer: result.acquirerCode ?? null,
    acquirerRef: result.acquirerRef ?? null,
    emvResponse: result.emvResponse ?? null,
    balanceMinor: result.balanceMinor ?? null,
    batchNumber: result.batchNumber ?? null,
    type: result.txnType,
    requestedAt: result.requestedAt,
    respondedAt: result.respondedAt,
    ...(result.additional ? { details: result.additional } : {}),
  };
}

export async function posRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;

  app.addHook('preHandler', async (request, reply) => {
    await authenticatePos(ctx, request, reply);
  });

  const run = async (
    request: FastifyRequest,
    reply: FastifyReply,
    txnType: TxnType,
    input: Record<string, unknown>,
  ) => {
    const terminal = request.terminal!;
    const switchRequest: SwitchRequest = {
      channel: 'REST',
      txnType,
      terminalId: terminal.terminal_id,
      stan: String(input.stan),
      amountMinor: Number(input.amountMinor ?? 0),
      cashbackMinor: Number(input.cashbackMinor ?? 0),
      currency: String(input.currency ?? terminal.merchant.currency ?? ctx.config.DEFAULT_CURRENCY),
      pan: input.pan as string | undefined,
      track2: input.track2 as string | undefined,
      expiry: input.expiry as string | undefined,
      cardToken: input.cardToken as string | undefined,
      pinBlock: input.pinBlock as string | undefined,
      emvData: input.emvData as string | undefined,
      entryMode: (input.entryMode as string | undefined) ?? '012',
      posConditionCode: input.posConditionCode as string | undefined,
      originalRrn: input.originalRrn as string | undefined,
      originalStan: input.originalStan as string | undefined,
      reference: input.reference as string | undefined,
      invoiceNumber: input.invoiceNumber as string | undefined,
      localDate: input.localDate as string | undefined,
      localTime: input.localTime as string | undefined,
      idempotencyKey: idempotencyKey(request),
      clientIp: request.ip,
    };

    const result = await ctx.processor.process(switchRequest);
    // A decline is a valid business answer, not an HTTP error.
    return reply.code(200).send(present(result));
  };

  app.post('/transactions/purchase', async (request, reply) => {
    const input = parse(purchaseSchema, request.body);
    const type: TxnType = (input.cashbackMinor ?? 0) > 0 ? 'PURCHASE_CASHBACK' : 'PURCHASE';
    return run(request, reply, type, input);
  });

  app.post('/transactions/refund', async (request, reply) =>
    run(request, reply, 'REFUND', parse(refundSchema, request.body)));

  app.post('/transactions/preauth', async (request, reply) =>
    run(request, reply, 'PREAUTH', parse(preAuthSchema, request.body)));

  app.post('/transactions/capture', async (request, reply) =>
    run(request, reply, 'CAPTURE', parse(captureSchema, request.body)));

  app.post('/transactions/void', async (request, reply) =>
    run(request, reply, 'VOID', parse(voidSchema, request.body)));

  app.post('/transactions/reversal', async (request, reply) =>
    run(request, reply, 'REVERSAL', parse(reversalSchema, request.body)));

  app.post('/transactions/cash-advance', async (request, reply) =>
    run(request, reply, 'CASH_ADVANCE', parse(purchaseSchema, request.body)));

  app.post('/transactions/balance-inquiry', async (request, reply) =>
    run(request, reply, 'BALANCE_INQUIRY', parse(balanceInquirySchema, request.body)));

  app.post('/batches/close', async (request, reply) =>
    run(request, reply, 'SETTLEMENT', parse(settlementSchema, request.body)));

  // ---- read-only endpoints -------------------------------------------------
  app.get('/transactions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const txn = /^[0-9a-f-]{36}$/i.test(id)
      ? await txnRepo.findById(id)
      : await txnRepo.findByRrn(id);
    if (!txn || txn.terminal_id !== request.terminal!.terminal_id) {
      throw errors.notFound('Transaction not found');
    }
    return reply.send(present({
      transactionId: txn.id,
      rrn: txn.rrn,
      stan: txn.stan,
      approved: txn.status === 'APPROVED',
      responseCode: txn.response_code ?? '96',
      responseMessage: txn.response_message ?? '',
      authCode: txn.auth_code,
      amountMinor: txn.amount_minor,
      currency: txn.currency,
      panMasked: txn.pan_masked,
      cardScheme: txn.card_scheme,
      acquirerCode: txn.acquirer_code,
      acquirerRef: txn.acquirer_ref,
      emvResponse: txn.emv_response,
      txnType: txn.txn_type,
      requestedAt: txn.requested_at.toISOString(),
      respondedAt: (txn.responded_at ?? txn.requested_at).toISOString(),
      additional: { status: txn.status },
    }));
  });

  app.get('/transactions', async (request, reply) => {
    const query = request.query as { limit?: string; offset?: string };
    const limit = Math.min(Number(query.limit ?? 50), 200);
    const offset = Math.max(Number(query.offset ?? 0), 0);
    const rows = await txnRepo.listForTerminal(request.terminal!.terminal_id, limit, offset);
    return reply.send({
      items: rows.map((txn) => ({
        transactionId: txn.id,
        rrn: txn.rrn,
        stan: txn.stan,
        type: txn.txn_type,
        status: txn.status,
        responseCode: txn.response_code,
        amountMinor: txn.amount_minor,
        currency: txn.currency,
        cardMasked: txn.pan_masked,
        authCode: txn.auth_code,
        requestedAt: txn.requested_at,
      })),
      limit,
      offset,
    });
  });

  app.get('/batches/current', async (request, reply) => {
    const terminal = request.terminal!;
    const batch = await batchesRepo.currentOpen(terminal.id, terminal.terminal_id);
    const totals = await txnRepo.batchTotals(batch.id);
    return reply.send({ batchNumber: batch.batch_number, openedAt: batch.opened_at, totals });
  });

  // ---- session management --------------------------------------------------
  app.post('/terminals/logon', async (request, reply) => {
    const terminal = request.terminal!;
    await terminalsRepo.touchLastSeen(terminal.id);
    const body = { keys: ctx.keyService.enabled ? await ctx.keyService.exchangeSessionKeys(terminal) : null };
    const batch = await batchesRepo.currentOpen(terminal.id, terminal.terminal_id);
    return reply.send({
      terminalId: terminal.terminal_id,
      merchantId: terminal.merchant.merchant_id,
      merchantName: terminal.merchant.name,
      currency: terminal.merchant.currency,
      batchNumber: batch.batch_number,
      requirePin: terminal.require_pin,
      requireMac: terminal.require_mac,
      serverTime: new Date().toISOString(),
      ...body,
    });
  });

  app.post('/echo', async (request, reply) => {
    await terminalsRepo.touchLastSeen(request.terminal!.id);
    return reply.send({ ok: true, serverTime: new Date().toISOString() });
  });
}
