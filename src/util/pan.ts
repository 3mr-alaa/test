/** PAN helpers: validation, masking, scheme detection. No PAN ever leaves here unmasked. */

export function luhnCheck(pan: string): boolean {
  if (!/^\d{12,19}$/.test(pan)) return false;
  let sum = 0;
  let double = false;
  for (let i = pan.length - 1; i >= 0; i--) {
    let digit = pan.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** 6-4 masking: 411111******1111 — PCI DSS 3.3 compliant display form. */
export function maskPan(pan: string): string {
  if (pan.length < 10) return '*'.repeat(pan.length);
  const first6 = pan.slice(0, 6);
  const last4 = pan.slice(-4);
  return `${first6}${'*'.repeat(pan.length - 10)}${last4}`;
}

export type CardScheme =
  | 'VISA' | 'MASTERCARD' | 'AMEX' | 'DISCOVER' | 'JCB' | 'DINERS'
  | 'UNIONPAY' | 'MEEZA' | 'MADA' | 'UNKNOWN';

/** Scheme detection from IIN ranges. Routing still uses the BIN table; this is for reporting/receipts. */
export function detectScheme(pan: string): CardScheme {
  if (/^4\d{12,18}$/.test(pan)) return 'VISA';
  if (/^(5[1-5]\d{14}|2(2[2-9]\d{12}|[3-6]\d{13}|7[01]\d{12}|720\d{12}))$/.test(pan)) return 'MASTERCARD';
  if (/^3[47]\d{13}$/.test(pan)) return 'AMEX';
  if (/^(6011|65|64[4-9])/.test(pan)) return 'DISCOVER';
  if (/^(352[89]|35[3-8]\d)/.test(pan)) return 'JCB';
  if (/^3(0[0-5]|[68]\d)/.test(pan)) return 'DINERS';
  if (/^62/.test(pan)) return 'UNIONPAY';
  if (/^507803/.test(pan)) return 'MEEZA';
  if (/^(588845|440647|440795|446404|457865|968\d{3})/.test(pan)) return 'MADA';
  return 'UNKNOWN';
}

/** Extract PAN + expiry from an ISO 7813 track 2 (`PAN=YYMMSSSDDD...`). */
export function parseTrack2(track2: string): { pan: string; expiry: string; serviceCode?: string } {
  const normalised = track2.replace(/^;/, '').replace(/\?$/, '').toUpperCase();
  const match = /^(\d{12,19})[=D](\d{4})(\d{3})?/.exec(normalised);
  if (!match) throw new Error('Malformed track 2 data');
  return { pan: match[1]!, expiry: match[2]!, serviceCode: match[3] };
}

/** Expiry is YYMM. Cards are valid through the last day of the stated month. */
export function isExpired(expiryYYMM: string, now = new Date()): boolean {
  if (!/^\d{4}$/.test(expiryYYMM)) return true;
  const year = 2000 + Number(expiryYYMM.slice(0, 2));
  const month = Number(expiryYYMM.slice(2, 4));
  if (month < 1 || month > 12) return true;
  const expiresAt = new Date(Date.UTC(year, month, 1));
  return now.getTime() >= expiresAt.getTime();
}
