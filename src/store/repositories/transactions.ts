import type { Db, DbClient } from '../db.js';
import { db } from '../db.js';
import { errors } from '../../util/errors.js';
import type { Channel, Transaction, TxnStatus, TxnType } from '../types.js';

export interface NewTransaction {
  rrn: string;
  stan: string;
  channel: Channel;
  mti?: string | null;
  processingCode?: string | null;
  txnType: TxnType;
  terminalPk: string | null;
  terminalId: string;
  merchantPk: string | null;
  merchantId: string;
  amountMinor: number;
  cashbackMinor?: number;
  currency: string;
  cardToken?: string | null;
  panMasked?: string | null;
  cardScheme?: string | null;
  entryMode?: string | null;
  originalTxnId?: string | null;
  batchId?: string | null;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  localDate?: string | null;
  localTime?: string | null;
  businessDate: string;
  additional?: Record<string, unknown>;
}

const UNIQUE_VIOLATION = '23505';

export const txnRepo = {
  /**
   * Insert the PENDING row before anything is sent to an acquirer. The unique
   * indexes on (terminal, STAN, business date) and (terminal, idempotency key)
   * make duplicate submissions fail here rather than double-charging a card.
   */
  async insertPending(input: NewTransaction, conn: Db | DbClient = db()): Promise<Transaction> {
    try {
      const { rows } = await conn.query(
        `INSERT INTO transactions
          (rrn, stan, channel, mti, processing_code, txn_type, terminal_pk, terminal_id,
           merchant_pk, merchant_id, amount_minor, cashback_minor, currency, card_token,
           pan_masked, card_scheme, entry_mode, original_txn_id, batch_id, idempotency_key,
           request_hash, local_date, local_time, business_date, additional)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
         RETURNING *`,
        [
          input.rrn, input.stan, input.channel, input.mti ?? null, input.processingCode ?? null,
          input.txnType, input.terminalPk, input.terminalId, input.merchantPk, input.merchantId,
          input.amountMinor, input.cashbackMinor ?? 0, input.currency, input.cardToken ?? null,
          input.panMasked ?? null, input.cardScheme ?? null, input.entryMode ?? null,
          input.originalTxnId ?? null, input.batchId ?? null, input.idempotencyKey ?? null,
          input.requestHash ?? null, input.localDate ?? null, input.localTime ?? null,
          input.businessDate, JSON.stringify(input.additional ?? {}),
        ],
      );
      return rows[0] as Transaction;
    } catch (err: any) {
      if (err?.code === UNIQUE_VIOLATION) {
        throw errors.duplicate(
          err.constraint === 'transactions_idempotency_idx'
            ? 'A transaction with this Idempotency-Key already exists'
            : 'STAN already used by this terminal today',
        );
      }
      throw err;
    }
  },

  async complete(
    id: string,
    result: {
      status: TxnStatus;
      responseCode: string;
      responseMessage?: string | null;
      authCode?: string | null;
      acquirerPk?: string | null;
      acquirerCode?: string | null;
      acquirerRef?: string | null;
      emvResponse?: string | null;
      latencyMs?: number | null;
      additional?: Record<string, unknown>;
    },
    conn: Db | DbClient = db(),
  ): Promise<Transaction> {
    const { rows } = await conn.query(
      `UPDATE transactions SET
         status = $2, response_code = $3, response_message = $4, auth_code = $5,
         acquirer_pk = COALESCE($6, acquirer_pk), acquirer_code = COALESCE($7, acquirer_code),
         acquirer_ref = COALESCE($8, acquirer_ref), emv_response = COALESCE($9, emv_response),
         responded_at = now(), latency_ms = $10,
         additional = additional || $11::jsonb
       WHERE id = $1 RETURNING *`,
      [
        id, result.status, result.responseCode, result.responseMessage ?? null, result.authCode ?? null,
        result.acquirerPk ?? null, result.acquirerCode ?? null, result.acquirerRef ?? null,
        result.emvResponse ?? null, result.latencyMs ?? null, JSON.stringify(result.additional ?? {}),
      ],
    );
    return rows[0] as Transaction;
  },

  async setAcquirer(id: string, acquirerPk: string, acquirerCode: string, conn: Db | DbClient = db()): Promise<void> {
    await conn.query('UPDATE transactions SET acquirer_pk = $2, acquirer_code = $3 WHERE id = $1',
      [id, acquirerPk, acquirerCode]);
  },

  async findById(id: string, conn: Db | DbClient = db()): Promise<Transaction | null> {
    const { rows } = await conn.query('SELECT * FROM transactions WHERE id = $1', [id]);
    return (rows[0] as Transaction) ?? null;
  },

  async findByRrn(rrn: string, conn: Db | DbClient = db()): Promise<Transaction | null> {
    const { rows } = await conn.query('SELECT * FROM transactions WHERE rrn = $1', [rrn]);
    return (rows[0] as Transaction) ?? null;
  },

  async findByIdempotencyKey(
    terminalId: string, key: string, conn: Db | DbClient = db(),
  ): Promise<Transaction | null> {
    const { rows } = await conn.query(
      'SELECT * FROM transactions WHERE terminal_id = $1 AND idempotency_key = $2', [terminalId, key]);
    return (rows[0] as Transaction) ?? null;
  },

  async findByStan(
    terminalId: string, stan: string, businessDate: string, conn: Db | DbClient = db(),
  ): Promise<Transaction | null> {
    const { rows } = await conn.query(
      'SELECT * FROM transactions WHERE terminal_id = $1 AND stan = $2 AND business_date = $3',
      [terminalId, stan, businessDate]);
    return (rows[0] as Transaction) ?? null;
  },

  /** Locate the original of a void/refund by RRN or by STAN within the business day. */
  async findOriginal(
    args: { terminalId: string; rrn?: string; stan?: string; businessDate?: string },
    conn: Db | DbClient = db(),
  ): Promise<Transaction | null> {
    if (args.rrn) {
      const { rows } = await conn.query(
        'SELECT * FROM transactions WHERE rrn = $1 AND terminal_id = $2', [args.rrn, args.terminalId]);
      return (rows[0] as Transaction) ?? null;
    }
    if (args.stan) {
      const { rows } = await conn.query(
        `SELECT * FROM transactions
         WHERE terminal_id = $1 AND stan = $2 AND business_date = COALESCE($3::date, business_date)
         ORDER BY requested_at DESC LIMIT 1`,
        [args.terminalId, args.stan, args.businessDate ?? null]);
      return (rows[0] as Transaction) ?? null;
    }
    return null;
  },

  /** Lock a row for update so a void and a late acquirer response cannot interleave. */
  async lockForUpdate(id: string, client: DbClient): Promise<Transaction | null> {
    const { rows } = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [id]);
    return (rows[0] as Transaction) ?? null;
  },

  async setStatus(id: string, status: TxnStatus, conn: Db | DbClient = db()): Promise<void> {
    await conn.query('UPDATE transactions SET status = $2 WHERE id = $1', [id, status]);
  },

  // ---- reversal queue -----------------------------------------------------
  async scheduleReversal(
    id: string, reason: string, delayMs = 0, conn: Db | DbClient = db(),
  ): Promise<void> {
    await conn.query(
      `UPDATE transactions
       SET reversal_state = 'PENDING', reversal_reason = $2,
           next_reversal_at = now() + ($3 || ' milliseconds')::interval
       WHERE id = $1 AND reversal_state IN ('NONE','PENDING','FAILED')`,
      [id, reason, delayMs],
    );
  },

  /** Atomically claim due reversals so several switch instances never double-send. */
  async claimDueReversals(limit: number, conn: Db | DbClient = db()): Promise<Transaction[]> {
    const { rows } = await conn.query(
      `UPDATE transactions SET reversal_attempts = reversal_attempts + 1,
              next_reversal_at = now() + interval '60 seconds'
       WHERE id IN (
         SELECT id FROM transactions
         WHERE reversal_state = 'PENDING' AND next_reversal_at <= now()
         ORDER BY next_reversal_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       RETURNING *`,
      [limit],
    );
    return rows as Transaction[];
  },

  async markReversalSent(id: string, conn: Db | DbClient = db()): Promise<void> {
    await conn.query(
      `UPDATE transactions SET reversal_state = 'SENT', status = 'REVERSED', next_reversal_at = NULL
       WHERE id = $1`, [id]);
  },

  async markReversalFailed(id: string, retryAtMs: number | null, conn: Db | DbClient = db()): Promise<void> {
    if (retryAtMs === null) {
      await conn.query(
        `UPDATE transactions SET reversal_state = 'FAILED', next_reversal_at = NULL WHERE id = $1`, [id]);
    } else {
      await conn.query(
        `UPDATE transactions SET reversal_state = 'PENDING',
                next_reversal_at = now() + ($2 || ' milliseconds')::interval WHERE id = $1`,
        [id, retryAtMs]);
    }
  },

  async countPendingReversals(conn: Db | DbClient = db()): Promise<number> {
    const { rows } = await conn.query(
      `SELECT count(*)::int AS n FROM transactions WHERE reversal_state = 'PENDING'`);
    return Number(rows[0]?.n ?? 0);
  },

  async addEvent(
    txnId: string, event: string, detail: Record<string, unknown> = {}, conn: Db | DbClient = db(),
  ): Promise<void> {
    await conn.query('INSERT INTO transaction_events (txn_id, event, detail) VALUES ($1,$2,$3)',
      [txnId, event, JSON.stringify(detail)]);
  },

  async listForTerminal(
    terminalId: string, limit = 50, offset = 0, conn: Db | DbClient = db(),
  ): Promise<Transaction[]> {
    const { rows } = await conn.query(
      `SELECT * FROM transactions WHERE terminal_id = $1
       ORDER BY requested_at DESC LIMIT $2 OFFSET $3`, [terminalId, limit, offset]);
    return rows as Transaction[];
  },

  /** Totals for a batch close / reconciliation advice. */
  async batchTotals(batchId: string, conn: Db | DbClient = db()): Promise<{
    saleCount: number; saleAmount: number; refundCount: number; refundAmount: number; netAmount: number;
  }> {
    const { rows } = await conn.query(
      `SELECT
         count(*) FILTER (WHERE txn_type IN ('PURCHASE','CASH_ADVANCE','PURCHASE_CASHBACK','CAPTURE'))::int AS sale_count,
         COALESCE(sum(amount_minor + cashback_minor) FILTER (WHERE txn_type IN ('PURCHASE','CASH_ADVANCE','PURCHASE_CASHBACK','CAPTURE')), 0)::bigint AS sale_amount,
         count(*) FILTER (WHERE txn_type = 'REFUND')::int AS refund_count,
         COALESCE(sum(amount_minor) FILTER (WHERE txn_type = 'REFUND'), 0)::bigint AS refund_amount
       FROM transactions
       WHERE batch_id = $1 AND status = 'APPROVED'`,
      [batchId],
    );
    const row = rows[0] ?? {};
    const saleAmount = Number(row.sale_amount ?? 0);
    const refundAmount = Number(row.refund_amount ?? 0);
    return {
      saleCount: Number(row.sale_count ?? 0),
      saleAmount,
      refundCount: Number(row.refund_count ?? 0),
      refundAmount,
      netAmount: saleAmount - refundAmount,
    };
  },
};
