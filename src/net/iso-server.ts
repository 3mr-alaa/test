import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/index.js';
import { FrameDecoder, encodeFrame, type FramingOptions } from './framing.js';
import { packMessage, unpackMessage } from '../iso8583/codec.js';
import type { IsoHandler } from './iso-handler.js';
import { childLogger, logger } from '../observability/logger.js';
import { isoConnections, isoMessages } from '../observability/metrics.js';
import { SwitchError } from '../util/errors.js';

/**
 * Inbound ISO 8583 listener for POS terminals.
 *
 * One TCP connection carries many transactions; each is framed with a length
 * header. Requests on a single connection are processed concurrently and
 * answered as they complete, so a slow acquirer never blocks another terminal's
 * transaction on the same socket.
 */
export class IsoServer {
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly framing: FramingOptions;
  private draining = false;

  constructor(
    private readonly cfg: Config,
    private readonly handler: IsoHandler,
  ) {
    this.framing = {
      header: cfg.ISO_LENGTH_HEADER,
      maxMessageBytes: cfg.ISO_MAX_MESSAGE_BYTES,
      lengthIncludesHeader: cfg.ISO_LENGTH_INCLUDES_HEADER,
    };
  }

  async start(): Promise<void> {
    const onConnection = (socket: net.Socket) => this.onConnection(socket);

    this.server = this.cfg.ISO_TLS_ENABLED
      ? tls.createServer({
          key: readFileSync(requireFile(this.cfg.ISO_TLS_KEY_FILE, 'ISO_TLS_KEY_FILE')),
          cert: readFileSync(requireFile(this.cfg.ISO_TLS_CERT_FILE, 'ISO_TLS_CERT_FILE')),
          ca: this.cfg.ISO_TLS_CA_FILE ? [readFileSync(this.cfg.ISO_TLS_CA_FILE)] : undefined,
          requestCert: this.cfg.ISO_TLS_REQUIRE_CLIENT_CERT,
          rejectUnauthorized: this.cfg.ISO_TLS_REQUIRE_CLIENT_CERT,
          minVersion: 'TLSv1.2',
        }, onConnection)
      : net.createServer(onConnection);

    this.server.maxConnections = this.cfg.ISO_MAX_CONNECTIONS;
    this.server.on('error', (err) => logger().error({ err }, 'iso server error'));

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.cfg.ISO_PORT, this.cfg.ISO_HOST, () => {
        this.server!.off('error', reject);
        logger().info(
          { port: this.cfg.ISO_PORT, host: this.cfg.ISO_HOST, tls: this.cfg.ISO_TLS_ENABLED },
          'ISO 8583 listener started',
        );
        resolve();
      });
    });
  }

  private onConnection(socket: net.Socket): void {
    if (this.draining) {
      socket.destroy();
      return;
    }
    const connectionId = randomUUID();
    const log = childLogger({ connectionId, remote: socket.remoteAddress });
    const decoder = new FrameDecoder(this.framing);

    this.sockets.add(socket);
    isoConnections.set(this.sockets.size);
    socket.setNoDelay(true);
    socket.setTimeout(this.cfg.ISO_IDLE_TIMEOUT_MS);
    log.info('terminal connected');

    socket.on('timeout', () => {
      log.info('terminal idle timeout, closing');
      socket.end();
    });

    socket.on('data', (chunk: Buffer) => {
      let frames: Buffer[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        log.warn({ err }, 'framing error, dropping connection');
        socket.destroy();
        return;
      }
      for (const frame of frames) void this.handleFrame(frame, socket, log);
    });

    socket.on('error', (err) => log.warn({ err }, 'terminal socket error'));
    socket.on('close', () => {
      this.sockets.delete(socket);
      isoConnections.set(this.sockets.size);
      log.info('terminal disconnected');
    });
  }

  private async handleFrame(frame: Buffer, socket: net.Socket, log: ReturnType<typeof childLogger>): Promise<void> {
    let requestMti = '????';
    try {
      const request = unpackMessage(frame);
      requestMti = request.mti;
      log.debug({ request: request.toSafeObject() }, 'iso request');

      const response = await this.handler.handle(request, { remoteAddress: socket.remoteAddress });
      log.debug({ response: response.toSafeObject() }, 'iso response');

      isoMessages.inc({ mti: response.mti, direction: 'out' });
      if (!socket.destroyed) socket.write(encodeFrame(packMessage(response), this.framing));
    } catch (err) {
      // A malformed frame still gets an answer when the MTI could be read, so
      // the terminal fails cleanly instead of waiting for its own timeout.
      const code = err instanceof SwitchError ? err.responseCode : '30';
      log.warn({ err, mti: requestMti }, 'unable to process frame');
      if (/^\d{4}$/.test(requestMti) && !socket.destroyed) {
        try {
          const { IsoMessage } = await import('../iso8583/message.js');
          const { responseMti } = await import('../iso8583/spec.js');
          const fallback = new IsoMessage(responseMti(requestMti)).set(39, code);
          socket.write(encodeFrame(packMessage(fallback), this.framing));
        } catch (writeErr) {
          log.error({ err: writeErr }, 'failed to send error response');
        }
      }
    }
  }

  /** Stop accepting new work, then let in-flight transactions finish. */
  async stop(graceMs: number): Promise<void> {
    this.draining = true;
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));

    const deadline = Date.now() + graceMs;
    while (this.sockets.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    isoConnections.set(0);
    logger().info('ISO 8583 listener stopped');
  }

  get connectionCount(): number {
    return this.sockets.size;
  }

  /** Bound address, for tests and for logging when port 0 was requested. */
  address(): net.AddressInfo | string | null {
    return this.server?.address() ?? null;
  }
}

function requireFile(path: string | undefined, name: string): string {
  if (!path) throw new Error(`${name} must be set when ISO_TLS_ENABLED=true`);
  return path;
}
