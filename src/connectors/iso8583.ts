import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { FrameDecoder, encodeFrame, type FramingOptions } from '../net/framing.js';
import { IsoMessage } from '../iso8583/message.js';
import { packMessage, unpackMessage } from '../iso8583/codec.js';
import { MTI, NETWORK_INFO_CODE } from '../iso8583/spec.js';
import { errors } from '../util/errors.js';
import { logger } from '../observability/logger.js';
import { hhmmss, mmdd, mmddhhmmss } from '../util/time.js';
import type { AcquirerConnector, AcquirerRequest, AcquirerResponse } from './types.js';

interface IsoConnectorConfig {
  host: string;
  port: number;
  tls?: boolean;
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
  echoIntervalMs?: number;
  reconnectBaseMs?: number;
  lengthHeader?: 'bin2' | 'ascii4';
  lengthIncludesHeader?: boolean;
  /** Institution identifiers the acquirer expects in DE 32/33. */
  acquirerInstitutionId?: string;
  forwardingInstitutionId?: string;
}

interface Pending {
  resolve: (msg: IsoMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Persistent ISO 8583 connection to an upstream acquirer/issuer host.
 *
 * Owns its own STAN sequence (the acquirer link is a separate numbering domain
 * from the terminal link), multiplexes concurrent requests over one socket by
 * matching responses on STAN, keeps the link alive with echo tests and
 * reconnects with exponential backoff.
 */
export class IsoConnector extends EventEmitter implements AcquirerConnector {
  readonly code: string;
  readonly name: string;
  private readonly cfg: IsoConnectorConfig;
  private readonly framing: FramingOptions;
  private socket?: net.Socket | tls.TLSSocket;
  private decoder: FrameDecoder;
  private readonly pending = new Map<string, Pending>();
  private stanCounter = Math.floor(Math.random() * 900_000);
  private connected = false;
  private stopping = false;
  private reconnectAttempts = 0;
  private echoTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(code: string, name: string, config: Record<string, unknown>) {
    super();
    this.code = code;
    this.name = name;
    this.cfg = config as unknown as IsoConnectorConfig;
    if (!this.cfg.host || !this.cfg.port) throw new Error(`Acquirer ${code}: host and port are required`);
    this.framing = {
      header: this.cfg.lengthHeader ?? 'bin2',
      maxMessageBytes: 64 * 1024,
      lengthIncludesHeader: this.cfg.lengthIncludesHeader ?? false,
    };
    this.decoder = new FrameDecoder(this.framing);
  }

  // ---- connection lifecycle ------------------------------------------------
  async start(): Promise<void> {
    this.stopping = false;
    await this.connect().catch((err) => {
      logger().warn({ err, acquirer: this.code }, 'initial acquirer connect failed, retrying in background');
      this.scheduleReconnect();
    });
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onConnect = () => {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.decoder.reset();
        logger().info({ acquirer: this.code, host: this.cfg.host, port: this.cfg.port }, 'acquirer link up');
        this.startEcho();
        this.sendNetworkMessage(NETWORK_INFO_CODE.LOGON).catch((err) =>
          logger().warn({ err, acquirer: this.code }, 'acquirer logon failed'));
        resolve();
      };

      const socket = this.cfg.tls
        ? tls.connect({
            host: this.cfg.host,
            port: this.cfg.port,
            ca: this.cfg.caFile ? [readFileSync(this.cfg.caFile)] : undefined,
            cert: this.cfg.certFile ? readFileSync(this.cfg.certFile) : undefined,
            key: this.cfg.keyFile ? readFileSync(this.cfg.keyFile) : undefined,
            rejectUnauthorized: this.cfg.rejectUnauthorized !== false,
            minVersion: 'TLSv1.2',
          }, onConnect)
        : net.createConnection({ host: this.cfg.host, port: this.cfg.port }, onConnect);

      socket.setNoDelay(true);
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (err) => {
        logger().error({ err, acquirer: this.code }, 'acquirer socket error');
        if (!this.connected) reject(err);
      });
      socket.on('close', () => this.onClose());
      this.socket = socket;
    });
  }

  private onClose(): void {
    const wasConnected = this.connected;
    this.connected = false;
    this.stopEcho();
    for (const [stan, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(errors.acquirerUnavailable(`Acquirer ${this.code} link dropped`));
      this.pending.delete(stan);
    }
    if (wasConnected) logger().warn({ acquirer: this.code }, 'acquirer link down');
    if (!this.stopping) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return;
    const base = this.cfg.reconnectBaseMs ?? 1_000;
    const delay = Math.min(base * 2 ** Math.min(this.reconnectAttempts, 6), 60_000);
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref();
  }

  private startEcho(): void {
    this.stopEcho();
    const interval = this.cfg.echoIntervalMs ?? 30_000;
    this.echoTimer = setInterval(() => {
      this.sendNetworkMessage(NETWORK_INFO_CODE.ECHO).catch((err) =>
        logger().warn({ err, acquirer: this.code }, 'echo failed'));
    }, interval);
    this.echoTimer.unref();
  }

  private stopEcho(): void {
    if (this.echoTimer) clearInterval(this.echoTimer);
    this.echoTimer = undefined;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopEcho();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await new Promise<void>((resolve) => {
      if (!this.socket) return resolve();
      this.socket.end(() => resolve());
      setTimeout(resolve, 2_000).unref();
    });
    this.socket?.destroy();
    this.socket = undefined;
    this.connected = false;
  }

  // ---- message plumbing ----------------------------------------------------
  private onData(chunk: Buffer): void {
    let frames: Buffer[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      logger().error({ err, acquirer: this.code }, 'framing error on acquirer link, resetting');
      this.socket?.destroy();
      return;
    }
    for (const frame of frames) {
      try {
        const message = unpackMessage(frame);
        const stan = message.get(11);
        if (message.mti === MTI.NETWORK_RESPONSE) continue;
        if (!stan) continue;
        const entry = this.pending.get(stan);
        if (!entry) {
          logger().warn({ acquirer: this.code, mti: message.mti, stan }, 'unmatched acquirer response (late?)');
          continue;
        }
        clearTimeout(entry.timer);
        this.pending.delete(stan);
        entry.resolve(message);
      } catch (err) {
        logger().error({ err, acquirer: this.code }, 'failed to parse acquirer message');
      }
    }
  }

  private nextStan(): string {
    this.stanCounter = (this.stanCounter + 1) % 1_000_000;
    return String(this.stanCounter).padStart(6, '0');
  }

  private async exchange(message: IsoMessage, timeoutMs: number): Promise<IsoMessage> {
    if (!this.connected || !this.socket) {
      throw errors.acquirerUnavailable(`Acquirer ${this.code} is not connected`);
    }
    const stan = message.require(11);
    const payload = packMessage(message);
    const frame = encodeFrame(payload, this.framing);

    return new Promise<IsoMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(stan);
        reject(errors.acquirerTimeout(`Acquirer ${this.code} did not answer within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(stan, { resolve, reject, timer });

      this.socket!.write(frame, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(stan);
          reject(errors.acquirerUnavailable(`Acquirer ${this.code} write failed: ${err.message}`));
        }
      });
    });
  }

  private async sendNetworkMessage(code: string): Promise<void> {
    if (!this.connected) return;
    const message = new IsoMessage(MTI.NETWORK_REQUEST)
      .set(7, mmddhhmmss())
      .set(11, this.nextStan())
      .set(70, code);
    const frame = encodeFrame(packMessage(message), this.framing);
    this.socket?.write(frame);
  }

  private buildRequest(request: AcquirerRequest, mti: string): IsoMessage {
    const now = new Date();
    const message = new IsoMessage(mti)
      .set(2, request.pan)
      .set(3, request.processingCode)
      .set(4, String(request.amountMinor).padStart(12, '0'))
      .set(7, mmddhhmmss(now))
      .set(11, this.nextStan())
      .set(12, request.localTime || hhmmss(now))
      .set(13, request.localDate || mmdd(now))
      .set(18, request.mcc)
      .set(22, request.entryMode)
      .set(25, request.posConditionCode)
      .set(37, request.rrn)
      .set(41, request.terminalId)
      .set(42, request.merchantId)
      .set(43, request.merchantName.slice(0, 40))
      .set(49, request.currency);

    if (request.expiry) message.set(14, request.expiry);
    if (request.track2) message.set(35, request.track2);
    if (request.pinBlock) message.set(52, request.pinBlock);
    if (request.emvData) message.set(55, request.emvData);
    if (request.cashbackMinor > 0) {
      message.set(54, `0002${request.currency}C${String(request.cashbackMinor).padStart(12, '0')}`);
    }
    if (this.cfg.acquirerInstitutionId) message.set(32, this.cfg.acquirerInstitutionId);
    if (this.cfg.forwardingInstitutionId) message.set(33, this.cfg.forwardingInstitutionId);
    if (request.reference) message.set(62, request.reference);

    if (request.isReversal || mti === MTI.REVERSAL_REQUEST) {
      // DE 90: original MTI + STAN + transmission date/time + acquirer + forwarding ids.
      const originalMti = MTI.FINANCIAL_REQUEST;
      const originalStan = (request.originalStan ?? request.stan).padStart(6, '0');
      message.set(90, `${originalMti}${originalStan}${mmddhhmmss(now)}${'0'.repeat(11)}${'0'.repeat(11)}`);
      if (request.originalAmountMinor !== undefined) {
        message.set(95, String(request.originalAmountMinor).padStart(12, '0').padEnd(42, '0'));
      }
    }
    return message;
  }

  private toResponse(message: IsoMessage): AcquirerResponse {
    const additional = message.get(54);
    let balanceMinor: number | null = null;
    if (additional && additional.length >= 20) {
      const amount = additional.slice(-12);
      if (/^\d{12}$/.test(amount)) balanceMinor = Number(amount);
    }
    return {
      responseCode: message.get(39) ?? '96',
      authCode: message.get(38) ?? null,
      acquirerRef: message.get(37) ?? null,
      emvResponse: message.get(55) ?? null,
      balanceMinor,
      raw: message.toSafeObject(),
    };
  }

  async send(request: AcquirerRequest): Promise<AcquirerResponse> {
    const mti = request.txnType === 'PREAUTH' ? MTI.AUTH_REQUEST : MTI.FINANCIAL_REQUEST;
    const response = await this.exchange(this.buildRequest(request, mti), this.cfg.timeoutMs ?? 25_000);
    return this.toResponse(response);
  }

  async reverse(request: AcquirerRequest): Promise<AcquirerResponse> {
    const message = this.buildRequest({ ...request, isReversal: true }, MTI.REVERSAL_REQUEST);
    const response = await this.exchange(message, this.cfg.timeoutMs ?? 25_000);
    return this.toResponse(response);
  }

  async settle(input: {
    terminalId: string; merchantId: string; batchNumber: number; currency: string;
    saleCount: number; saleAmount: number; refundCount: number; refundAmount: number;
  }): Promise<AcquirerResponse> {
    const now = new Date();
    const message = new IsoMessage(MTI.RECONCILIATION_REQUEST)
      .set(3, '920000')
      .set(7, mmddhhmmss(now))
      .set(11, this.nextStan())
      .set(12, hhmmss(now))
      .set(13, mmdd(now))
      .set(15, mmdd(now))
      .set(41, input.terminalId)
      .set(42, input.merchantId)
      .set(49, input.currency)
      .set(60, `${String(input.batchNumber).padStart(6, '0')}${String(input.saleCount).padStart(6, '0')}` +
        `${String(input.saleAmount).padStart(12, '0')}${String(input.refundCount).padStart(6, '0')}` +
        `${String(input.refundAmount).padStart(12, '0')}`);
    const response = await this.exchange(message, this.cfg.timeoutMs ?? 25_000);
    return this.toResponse(response);
  }

  async isHealthy(): Promise<boolean> {
    return this.connected;
  }
}
