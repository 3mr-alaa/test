import { describe, expect, it } from 'vitest';
import { FrameDecoder, encodeFrame, type FramingOptions } from '../src/net/framing.js';

const bin2: FramingOptions = { header: 'bin2', maxMessageBytes: 4096, lengthIncludesHeader: false };
const ascii4: FramingOptions = { header: 'ascii4', maxMessageBytes: 4096, lengthIncludesHeader: false };

describe('frame encoding', () => {
  it('prefixes a 2-byte big-endian length', () => {
    const frame = encodeFrame(Buffer.from('0200TEST'), bin2);
    expect(frame.readUInt16BE(0)).toBe(8);
    expect(frame.subarray(2).toString()).toBe('0200TEST');
  });

  it('prefixes four ASCII digits', () => {
    expect(encodeFrame(Buffer.from('0200TEST'), ascii4).toString()).toBe('00080200TEST');
  });

  it('can count the header itself when the host requires it', () => {
    const frame = encodeFrame(Buffer.from('0200TEST'), { ...bin2, lengthIncludesHeader: true });
    expect(frame.readUInt16BE(0)).toBe(10);
  });
});

describe('frame decoding', () => {
  it('reassembles a message split across TCP segments', () => {
    const decoder = new FrameDecoder(bin2);
    const frame = encodeFrame(Buffer.from('0200PAYLOAD'), bin2);
    expect(decoder.push(frame.subarray(0, 1))).toEqual([]);
    expect(decoder.push(frame.subarray(1, 5))).toEqual([]);
    const out = decoder.push(frame.subarray(5));
    expect(out).toHaveLength(1);
    expect(out[0]!.toString()).toBe('0200PAYLOAD');
  });

  it('splits several messages arriving in one segment', () => {
    const decoder = new FrameDecoder(bin2);
    const combined = Buffer.concat([
      encodeFrame(Buffer.from('0200A'), bin2),
      encodeFrame(Buffer.from('0200BB'), bin2),
      encodeFrame(Buffer.from('0200CCC'), bin2),
    ]);
    expect(decoder.push(combined).map((f) => f.toString())).toEqual(['0200A', '0200BB', '0200CCC']);
    expect(decoder.pending).toBe(0);
  });

  it('keeps a partial trailing message buffered', () => {
    const decoder = new FrameDecoder(bin2);
    const combined = Buffer.concat([
      encodeFrame(Buffer.from('0200A'), bin2),
      encodeFrame(Buffer.from('0200BB'), bin2).subarray(0, 3),
    ]);
    expect(decoder.push(combined)).toHaveLength(1);
    expect(decoder.pending).toBe(3);
  });

  it('rejects a length beyond the configured maximum', () => {
    const decoder = new FrameDecoder({ ...bin2, maxMessageBytes: 16 });
    const head = Buffer.alloc(2);
    head.writeUInt16BE(9000, 0);
    expect(() => decoder.push(head)).toThrow(/out of range/);
  });

  it('rejects a zero length instead of spinning', () => {
    const decoder = new FrameDecoder(bin2);
    expect(() => decoder.push(Buffer.from([0, 0]))).toThrow(/out of range/);
  });

  it('rejects a non-numeric ASCII header', () => {
    const decoder = new FrameDecoder(ascii4);
    expect(() => decoder.push(Buffer.from('ABCD0200'))).toThrow(/Invalid ASCII length header/);
  });
});
