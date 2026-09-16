/**
 * ISO 8583:1987 field dictionary for the POS-to-switch interface.
 *
 * Wire conventions (see docs/ISO8583-SPEC.md):
 *   - The whole message is ASCII.
 *   - MTI: 4 ASCII digits.
 *   - Bitmaps: 16 uppercase hex ASCII characters each (primary, and secondary
 *     when bit 1 is set).
 *   - Variable fields carry their length as 2 (LLVAR) or 3 (LLLVAR) ASCII
 *     digits counting *transmitted characters*.
 *   - Binary fields (`b`) travel as uppercase hex ASCII, so a b-64 field is
 *     16 characters on the wire.
 */

export type FieldType = 'n' | 'an' | 'ans' | 'z' | 'b';
export type LengthType = 'fixed' | 'llvar' | 'lllvar';

export interface FieldSpec {
  id: number;
  name: string;
  type: FieldType;
  /** Fixed fields: exact length. Variable fields: maximum length. */
  length: number;
  lengthType: LengthType;
  /** True when the element must never be written to logs or the database. */
  sensitive?: boolean;
  /** Numeric fields are right-aligned zero-filled, others left-aligned space-filled. */
  padChar?: string;
}

const f = (
  id: number,
  name: string,
  type: FieldType,
  length: number,
  lengthType: LengthType = 'fixed',
  sensitive = false,
): FieldSpec => ({ id, name, type, length, lengthType, sensitive });

export const FIELDS: Readonly<Record<number, FieldSpec>> = Object.freeze({
  2: f(2, 'Primary Account Number', 'n', 19, 'llvar', true),
  3: f(3, 'Processing Code', 'n', 6),
  4: f(4, 'Amount, Transaction', 'n', 12),
  5: f(5, 'Amount, Settlement', 'n', 12),
  6: f(6, 'Amount, Cardholder Billing', 'n', 12),
  7: f(7, 'Transmission Date and Time', 'n', 10),
  9: f(9, 'Conversion Rate, Settlement', 'n', 8),
  10: f(10, 'Conversion Rate, Cardholder Billing', 'n', 8),
  11: f(11, 'System Trace Audit Number', 'n', 6),
  12: f(12, 'Time, Local Transaction', 'n', 6),
  13: f(13, 'Date, Local Transaction', 'n', 4),
  14: f(14, 'Date, Expiration', 'n', 4, 'fixed', true),
  15: f(15, 'Date, Settlement', 'n', 4),
  18: f(18, 'Merchant Category Code', 'n', 4),
  19: f(19, 'Acquiring Institution Country Code', 'n', 3),
  22: f(22, 'POS Entry Mode', 'n', 3),
  23: f(23, 'Card Sequence Number', 'n', 3),
  25: f(25, 'POS Condition Code', 'n', 2),
  26: f(26, 'POS PIN Capture Code', 'n', 2),
  28: f(28, 'Amount, Transaction Fee', 'an', 9),
  32: f(32, 'Acquiring Institution ID Code', 'n', 11, 'llvar'),
  33: f(33, 'Forwarding Institution ID Code', 'n', 11, 'llvar'),
  35: f(35, 'Track 2 Data', 'z', 37, 'llvar', true),
  36: f(36, 'Track 3 Data', 'z', 104, 'lllvar', true),
  37: f(37, 'Retrieval Reference Number', 'an', 12),
  38: f(38, 'Authorization Identification Response', 'an', 6),
  39: f(39, 'Response Code', 'an', 2),
  41: f(41, 'Card Acceptor Terminal ID', 'ans', 8),
  42: f(42, 'Card Acceptor ID Code', 'ans', 15),
  43: f(43, 'Card Acceptor Name/Location', 'ans', 40),
  45: f(45, 'Track 1 Data', 'ans', 76, 'llvar', true),
  48: f(48, 'Additional Data - Private', 'ans', 999, 'lllvar'),
  49: f(49, 'Currency Code, Transaction', 'n', 3),
  50: f(50, 'Currency Code, Settlement', 'n', 3),
  52: f(52, 'PIN Data', 'b', 64, 'fixed', true),
  53: f(53, 'Security Related Control Information', 'n', 16),
  54: f(54, 'Additional Amounts', 'ans', 120, 'lllvar'),
  55: f(55, 'ICC Data - EMV', 'b', 999, 'lllvar'),
  56: f(56, 'Original Data Elements (extended)', 'ans', 35, 'lllvar'),
  57: f(57, 'Authorization Life Cycle Code', 'ans', 3),
  58: f(58, 'Authorizing Agent Institution ID', 'ans', 11, 'lllvar'),
  59: f(59, 'Transport Data', 'ans', 999, 'lllvar'),
  60: f(60, 'Reserved Private - Terminal/Batch', 'ans', 999, 'lllvar'),
  61: f(61, 'Reserved Private - Cardholder/Auth', 'ans', 999, 'lllvar'),
  62: f(62, 'Reserved Private - Invoice/Reference', 'ans', 999, 'lllvar'),
  63: f(63, 'Reserved Private - Switch Data', 'ans', 999, 'lllvar'),
  70: f(70, 'Network Management Information Code', 'n', 3),
  90: f(90, 'Original Data Elements', 'n', 42),
  95: f(95, 'Replacement Amounts', 'an', 42),
  100: f(100, 'Receiving Institution ID Code', 'n', 11, 'llvar'),
  102: f(102, 'Account Identification 1', 'ans', 28, 'llvar'),
  103: f(103, 'Account Identification 2', 'ans', 28, 'llvar'),
  123: f(123, 'POS Data Code', 'ans', 999, 'lllvar'),
  128: f(128, 'Message Authentication Code', 'b', 64, 'fixed'),
});

export function fieldSpec(id: number): FieldSpec {
  const spec = FIELDS[id];
  if (!spec) throw new Error(`Field ${id} is not defined in the switch dictionary`);
  return spec;
}

export function isDefinedField(id: number): boolean {
  return FIELDS[id] !== undefined;
}

/** Fields that must be scrubbed before a message is logged or persisted. */
export const SENSITIVE_FIELDS: ReadonlySet<number> = new Set(
  Object.values(FIELDS).filter((s) => s.sensitive).map((s) => s.id),
);

// ---------------------------------------------------------------------------
// Message type indicators
// ---------------------------------------------------------------------------
export const MTI = {
  AUTH_REQUEST: '0100',
  AUTH_RESPONSE: '0110',
  FINANCIAL_REQUEST: '0200',
  FINANCIAL_RESPONSE: '0210',
  FINANCIAL_ADVICE: '0220',
  FINANCIAL_ADVICE_RESPONSE: '0230',
  REVERSAL_REQUEST: '0400',
  REVERSAL_RESPONSE: '0410',
  REVERSAL_ADVICE: '0420',
  REVERSAL_ADVICE_RESPONSE: '0430',
  RECONCILIATION_REQUEST: '0500',
  RECONCILIATION_RESPONSE: '0510',
  NETWORK_REQUEST: '0800',
  NETWORK_RESPONSE: '0810',
} as const;

export const NETWORK_INFO_CODE = {
  LOGON: '001',
  LOGOFF: '002',
  ECHO: '301',
  KEY_EXCHANGE: '101',
  KEY_CHANGE: '162',
} as const;

/** Response MTI for a given request MTI (request + 0x10 on the third digit). */
export function responseMti(requestMti: string): string {
  if (!/^\d{4}$/.test(requestMti)) throw new Error(`Invalid MTI: ${requestMti}`);
  const third = Number(requestMti[2]);
  return `${requestMti.slice(0, 2)}${third + 1}${requestMti[3]}`;
}

export const PROCESSING_CODE = {
  PURCHASE: '000000',
  CASH_ADVANCE: '010000',
  PURCHASE_WITH_CASHBACK: '090000',
  REFUND: '200000',
  PRE_AUTH: '030000',
  PRE_AUTH_COMPLETION: '000000',
  BALANCE_INQUIRY: '310000',
  VOID: '020000',
  SETTLEMENT: '920000',
} as const;
