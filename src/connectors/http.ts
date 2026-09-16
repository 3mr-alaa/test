import { createHmac, randomUUID } from 'node:crypto';
import { Agent, request as undiciRequest } from 'undici';
import { errors } from '../util/errors.js';
import { logger } from '../observability/logger.js';
import type { AcquirerConnector, AcquirerRequest, AcquirerResponse } from './types.js';

interface HttpConnectorConfig {
  baseUrl: string;
  authPath?: string;
  reversalPath?: string;
  settlementPath?: string;
  healthPath?: string;
  apiKey?: string;
  hmacSecret?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Map acquirer-specific response codes onto ISO DE 39 codes. */
  responseCodeMap?: Record<string, string>;
}

/**
 * JSON/HTTPS acquirer connector — the shape most modern processors expose.
 * Signs each request with HMAC-SHA256 over `timestamp.nonce.body` when a shared
 * secret is configured.
 */
export class HttpConnector implements AcquirerConnector {
  readonly code: string;
  readonly name: string;
  private readonly cfg: HttpConnectorConfig;
  private readonly agent: Agent;

  constructor(code: string, name: string, config: Record<string, unknown>) {
    this.code = code;
    this.name = name;
    this.cfg = config as unknown as HttpConnectorConfig;
    if (!this.cfg.baseUrl) throw new Error(`Acquirer ${code}: baseUrl is required`);
    this.agent = new Agent({
      connections: 32,
      keepAliveTimeout: 30_000,
      connectTimeout: 5_000,
      headersTimeout: this.cfg.timeoutMs ?? 25_000,
      bodyTimeout: this.cfg.timeoutMs ?? 25_000,
    });
  }

  private sign(body: string): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-request-id': randomUUID(),
      ...(this.cfg.headers ?? {}),
    };
    if (this.cfg.apiKey) headers['x-api-key'] = this.cfg.apiKey;
    if (this.cfg.hmacSecret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const nonce = randomUUID();
      headers['x-timestamp'] = timestamp;
      headers['x-nonce'] = nonce;
      headers['x-signature'] = createHmac('sha256', this.cfg.hmacSecret)
        .update(`${timestamp}.${nonce}.${body}`)
        .digest('hex');
    }
    return headers;
  }

  private async post(path: string, payload: unknown): Promise<AcquirerResponse> {
    const body = JSON.stringify(payload);
    const url = new URL(path, this.cfg.baseUrl).toString();
    try {
      const response = await undiciRequest(url, {
        method: 'POST',
        body,
        headers: this.sign(body),
        dispatcher: this.agent,
      });
      const text = await response.body.text();
      if (response.statusCode >= 500) {
        throw errors.acquirerUnavailable(`Acquirer ${this.code} returned HTTP ${response.statusCode}`);
      }
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw errors.acquirerUnavailable(`Acquirer ${this.code} returned a non-JSON body`);
      }
      const rawCode = String(parsed.responseCode ?? parsed.response_code ?? parsed.code ?? '96');
      return {
        responseCode: this.cfg.responseCodeMap?.[rawCode] ?? rawCode,
        authCode: parsed.authCode ?? parsed.authorizationCode ?? null,
        acquirerRef: parsed.reference ?? parsed.acquirerRef ?? parsed.id ?? null,
        emvResponse: parsed.emvResponse ?? null,
        balanceMinor: parsed.balanceMinor ?? null,
        raw: typeof parsed === 'object' && parsed ? { status: String(response.statusCode) } : undefined,
      };
    } catch (err: any) {
      if (err?.code === 'UND_ERR_HEADERS_TIMEOUT' || err?.code === 'UND_ERR_BODY_TIMEOUT'
          || err?.name === 'AbortError' || err?.code === 'UND_ERR_CONNECT_TIMEOUT') {
        throw errors.acquirerTimeout(`Acquirer ${this.code} timed out`);
      }
      if (err?.responseCode) throw err;
      logger().error({ err, acquirer: this.code }, 'acquirer transport failure');
      throw errors.acquirerUnavailable(`Acquirer ${this.code}: ${err?.message ?? 'transport error'}`);
    }
  }

  async send(request: AcquirerRequest): Promise<AcquirerResponse> {
    return this.post(this.cfg.authPath ?? '/authorize', this.toPayload(request));
  }

  async reverse(request: AcquirerRequest): Promise<AcquirerResponse> {
    return this.post(this.cfg.reversalPath ?? '/reverse', {
      ...this.toPayload(request),
      originalRrn: request.originalRrn ?? request.rrn,
      reason: request.reversalReason ?? 'TIMEOUT',
    });
  }

  async settle(input: {
    terminalId: string; merchantId: string; batchNumber: number; currency: string;
    saleCount: number; saleAmount: number; refundCount: number; refundAmount: number;
  }): Promise<AcquirerResponse> {
    return this.post(this.cfg.settlementPath ?? '/settle', input);
  }

  private toPayload(request: AcquirerRequest) {
    return {
      rrn: request.rrn,
      stan: request.stan,
      type: request.txnType,
      processingCode: request.processingCode,
      amount: request.amountMinor,
      cashback: request.cashbackMinor,
      currency: request.currency,
      pan: request.pan,
      expiry: request.expiry,
      track2: request.track2,
      entryMode: request.entryMode,
      posConditionCode: request.posConditionCode,
      pinBlock: request.pinBlock,
      emvData: request.emvData,
      terminalId: request.terminalId,
      merchantId: request.merchantId,
      merchantName: request.merchantName,
      mcc: request.mcc,
      localDate: request.localDate,
      localTime: request.localTime,
      originalRrn: request.originalRrn,
      reference: request.reference,
    };
  }

  async isHealthy(): Promise<boolean> {
    if (!this.cfg.healthPath) return true;
    try {
      const response = await undiciRequest(new URL(this.cfg.healthPath, this.cfg.baseUrl).toString(), {
        method: 'GET', dispatcher: this.agent,
      });
      await response.body.dump();
      return response.statusCode < 400;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    await this.agent.close();
  }
}
