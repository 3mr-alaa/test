/** ISO 8583 date/time helpers. The switch works in UTC end to end. */

const pad = (n: number, width: number) => String(n).padStart(width, '0');

export function mmddhhmmss(d = new Date()): string {
  return (
    pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2) +
    pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2) + pad(d.getUTCSeconds(), 2)
  );
}

export function hhmmss(d = new Date()): string {
  return pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2) + pad(d.getUTCSeconds(), 2);
}

export function mmdd(d = new Date()): string {
  return pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2);
}

export function yymmdd(d = new Date()): string {
  return pad(d.getUTCFullYear() % 100, 2) + pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2);
}

/** Business date used for duplicate detection and settlement windows (UTC calendar day). */
export function businessDate(d = new Date()): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
