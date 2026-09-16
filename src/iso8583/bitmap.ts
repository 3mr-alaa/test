/** Primary/secondary bitmap encoding as 16-character uppercase hex ASCII blocks. */

export function fieldsToBitmapHex(fields: Iterable<number>): string {
  const ids = [...fields].filter((id) => id >= 2 && id <= 128).sort((a, b) => a - b);
  const needsSecondary = ids.some((id) => id > 64);
  const bits = new Uint8Array(16); // 128 bits
  if (needsSecondary) bits[0] = 0x80; // bit 1 flags the secondary bitmap
  for (const id of ids) {
    const index = id - 1;
    const byte = Math.floor(index / 8);
    const bit = 7 - (index % 8);
    bits[byte]! |= 1 << bit;
  }
  const size = needsSecondary ? 16 : 8;
  return Buffer.from(bits.subarray(0, size)).toString('hex').toUpperCase();
}

export function bitmapHexToFields(hex: string): number[] {
  if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error('Bitmap is not valid hex');
  }
  const bytes = Buffer.from(hex, 'hex');
  const fields: number[] = [];
  for (let i = 0; i < bytes.length * 8; i++) {
    const byte = bytes[Math.floor(i / 8)]!;
    const bit = 7 - (i % 8);
    if ((byte >> bit) & 1) fields.push(i + 1);
  }
  // Bit 1 is the secondary-bitmap presence flag, not a data element.
  return fields.filter((id) => id !== 1);
}

export function hasSecondaryBitmap(primaryHex: string): boolean {
  const first = Number.parseInt(primaryHex.slice(0, 1), 16);
  return (first & 0x8) !== 0;
}
