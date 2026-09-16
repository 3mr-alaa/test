import { randomBytes, randomUUID } from 'node:crypto';

const RRN_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function uuid(): string {
  return randomUUID();
}

/**
 * Retrieval Reference Number (DE 37): 12 alphanumeric characters, globally
 * unique per switch. Layout: YDDDHH + 6 random base36 chars, which keeps it
 * sortable by capture window while staying collision-safe.
 */
export function generateRrn(now = new Date()): string {
  const year = now.getUTCFullYear() % 10;
  const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 0);
  const dayOfYear = Math.floor((now.getTime() - startOfYear) / 86_400_000);
  const hour = now.getUTCHours();
  const prefix = `${year}${String(dayOfYear).padStart(3, '0')}${String(hour).padStart(2, '0')}`;
  const bytes = randomBytes(6);
  let suffix = '';
  for (const b of bytes) suffix += RRN_ALPHABET[b % 36];
  return (prefix + suffix).slice(0, 12);
}

/** Authorisation code (DE 38) used when the switch itself approves (stand-in). */
export function generateAuthCode(): string {
  const bytes = randomBytes(6);
  let code = '';
  for (const b of bytes) code += RRN_ALPHABET[b % 36];
  return code;
}

export function generateApiKey(): string {
  return `psk_${randomBytes(24).toString('base64url')}`;
}

export function generateSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64');
}
