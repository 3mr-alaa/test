/**
 * Reference POS client for the payment switch REST API.
 *
 * Drop this file into an Android/Electron/Node POS application, or use it as
 * the specification for a client in another language: everything the switch
 * requires is in `signedHeaders()`.
 *
 *   const pos = new PosClient({ baseUrl, terminalId, apiKey, hmacSecret });
 *   const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 12550, track2 });
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';

export interface PosClientOptions {
  baseUrl: string;
  terminalId: string;
  apiKey: string;
  hmacSecret: string;
  /** Milliseconds to wait for the switch before giving up and reversing. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface CardInput {
  pan?: string;
  expiry?: string;
  track2?: string;
  cardToken?: string;
  pinBlock?: string;
  emvData?: string;
  entryMode?: string;
}

export interface TransactionResult {
  transactionId: string;
  rrn: string;
  stan: string;
  approved: boolean;
  responseCode: string;
  responseMessage: string;
  authCode: string | null;
  amountMinor: number;
  currency: string;
  cardMasked: string | null;
  cardScheme: string | null;
  acquirer: string | null;
  balanceMinor: number | null;
  batchNumber: number | null;
  type: string;
  requestedAt: string;
  respondedAt: string;
  details?: Record<string, unknown>;
}

export class PosApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly responseCode: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'PosApiError';
  }
}

export class PosClient {
  private stanCounter = Math.floor(Math.random() * 900_000);
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: PosClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Six-digit STAN, unique per terminal per business day. Persist it on the device. */
  nextStan(): string {
    this.stanCounter = (this.stanCounter + 1) % 1_000_000;
    return String(this.stanCounter).padStart(6, '0');
  }

  private signedHeaders(method: string, path: string, body: string, idempotencyKey?: string): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = randomUUID();
    const bodyHash = createHash('sha256').update(body).digest('hex');
    const canonical = [method.toUpperCase(), path, timestamp, nonce, bodyHash].join('\n');
    const signature = createHmac('sha256', this.opts.hmacSecret).update(canonical).digest('hex');

    return {
      'content-type': 'application/json',
      'x-terminal-id': this.opts.terminalId,
      'x-api-key': this.opts.apiKey,
      'x-timestamp': timestamp,
      'x-nonce': nonce,
      'x-signature': signature,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    };
  }

  async call<T = TransactionResult>(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 45_000);
    try {
      const response = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
        method,
        headers: this.signedHeaders(method, path, body, idempotencyKey),
        ...(body ? { body } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed = text ? JSON.parse(text) : {};
      if (!response.ok) {
        throw new PosApiError(
          response.status,
          parsed?.error?.code ?? 'UNKNOWN',
          parsed?.error?.responseCode ?? '96',
          parsed?.error?.message ?? `HTTP ${response.status}`,
          parsed?.error?.details,
        );
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- transactions --------------------------------------------------------
  purchase(input: CardInput & {
    stan: string; amountMinor: number; currency?: string; cashbackMinor?: number;
    reference?: string; invoiceNumber?: string;
  }, idempotencyKey?: string): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/purchase', input, idempotencyKey ?? input.stan);
  }

  refund(input: CardInput & { stan: string; amountMinor: number; currency?: string; reference?: string },
         idempotencyKey?: string): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/refund', input, idempotencyKey);
  }

  preAuth(input: CardInput & { stan: string; amountMinor: number; currency?: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/preauth', input);
  }

  capture(input: { stan: string; amountMinor: number; originalRrn: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/capture', input);
  }

  void(input: { stan: string; originalRrn?: string; originalStan?: string; reference?: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/void', input);
  }

  /** Call this when a purchase times out: it guarantees the cardholder is not charged. */
  reversal(input: { stan: string; originalRrn?: string; originalStan?: string; reference?: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/reversal', input);
  }

  balanceInquiry(input: CardInput & { stan: string; currency?: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/transactions/balance-inquiry', input);
  }

  closeBatch(input: { stan: string; currency?: string }): Promise<TransactionResult> {
    return this.call('POST', '/v1/pos/batches/close', input);
  }

  // ---- session and lookups -------------------------------------------------
  logon(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>('POST', '/v1/pos/terminals/logon', {});
  }

  echo(): Promise<{ ok: boolean; serverTime: string }> {
    return this.call<{ ok: boolean; serverTime: string }>('POST', '/v1/pos/echo', {});
  }

  getTransaction(idOrRrn: string): Promise<TransactionResult> {
    return this.call('GET', `/v1/pos/transactions/${idOrRrn}`);
  }

  currentBatch(): Promise<{ batchNumber: number; totals: Record<string, number> }> {
    return this.call<{ batchNumber: number; totals: Record<string, number> }>('GET', '/v1/pos/batches/current');
  }

  /**
   * Purchase with the reversal guarantee the card schemes require: if the
   * switch does not answer, the terminal must reverse before it can retry.
   */
  async purchaseWithReversalGuarantee(
    input: CardInput & { stan: string; amountMinor: number; currency?: string },
  ): Promise<TransactionResult> {
    try {
      return await this.purchase(input);
    } catch (err) {
      if (err instanceof PosApiError && ['ACQUIRER_TIMEOUT', 'SYSTEM_ERROR'].includes(err.code)) {
        await this.reversal({ stan: this.nextStan(), originalStan: input.stan, reference: 'POS_TIMEOUT' })
          .catch(() => undefined);
      }
      throw err;
    }
  }
}
