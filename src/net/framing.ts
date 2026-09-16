import { errors } from '../util/errors.js';

export type LengthHeader = 'bin2' | 'ascii4';

export interface FramingOptions {
  header: LengthHeader;
  maxMessageBytes: number;
  /** Some hosts count the header itself in the declared length. */
  lengthIncludesHeader: boolean;
}

export function headerSize(header: LengthHeader): number {
  return header === 'bin2' ? 2 : 4;
}

export function encodeFrame(payload: Buffer, opts: FramingOptions): Buffer {
  const size = headerSize(opts.header);
  const declared = opts.lengthIncludesHeader ? payload.length + size : payload.length;
  if (declared > opts.maxMessageBytes) {
    throw errors.formatError(`Outbound message of ${declared} bytes exceeds the configured limit`);
  }
  if (opts.header === 'bin2') {
    const head = Buffer.alloc(2);
    head.writeUInt16BE(declared, 0);
    return Buffer.concat([head, payload]);
  }
  if (declared > 9999) throw errors.formatError('ASCII-4 length header cannot express this message');
  return Buffer.concat([Buffer.from(String(declared).padStart(4, '0'), 'ascii'), payload]);
}

/**
 * Streaming decoder for length-prefixed ISO 8583 frames. TCP gives no message
 * boundaries, so every byte is buffered until a full frame is available;
 * oversized or nonsensical lengths raise instead of growing the buffer without
 * bound.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly opts: FramingOptions) {}

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    const size = headerSize(this.opts.header);

    for (;;) {
      if (this.buffer.length < size) break;

      let declared: number;
      if (this.opts.header === 'bin2') {
        declared = this.buffer.readUInt16BE(0);
      } else {
        const raw = this.buffer.subarray(0, 4).toString('ascii');
        if (!/^\d{4}$/.test(raw)) throw errors.formatError('Invalid ASCII length header');
        declared = Number(raw);
      }

      const payloadLength = this.opts.lengthIncludesHeader ? declared - size : declared;
      if (payloadLength <= 0 || payloadLength > this.opts.maxMessageBytes) {
        throw errors.formatError(`Declared message length ${payloadLength} is out of range`);
      }
      if (this.buffer.length < size + payloadLength) break;

      frames.push(this.buffer.subarray(size, size + payloadLength));
      this.buffer = this.buffer.subarray(size + payloadLength);
    }

    if (this.buffer.length > this.opts.maxMessageBytes + size) {
      throw errors.formatError('Receive buffer overflow');
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  get pending(): number {
    return this.buffer.length;
  }
}
