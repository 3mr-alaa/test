import type { Channel, Transaction, TxnType } from '../store/types.js';

/** Normalised transaction request, whatever front-end it arrived on. */
export interface SwitchRequest {
  channel: Channel;
  txnType: TxnType;
  terminalId: string;
  stan: string;
  /** Present for ISO terminals that supply their own RRN; otherwise generated. */
  rrn?: string;
  amountMinor: number;
  cashbackMinor?: number;
  currency: string;
  /** Clear PAN, only ever held in memory for the lifetime of the request. */
  pan?: string;
  track2?: string;
  expiry?: string;
  cardToken?: string;
  entryMode?: string;
  posConditionCode?: string;
  /** PIN block encrypted under the terminal PIN key, 16 hex characters. */
  pinBlock?: string;
  emvData?: string;
  originalRrn?: string;
  originalStan?: string;
  originalTxnId?: string;
  reference?: string;
  invoiceNumber?: string;
  localDate?: string;
  localTime?: string;
  idempotencyKey?: string;
  requestHash?: string;
  mti?: string;
  processingCode?: string;
  clientIp?: string;
  additional?: Record<string, unknown>;
}

export interface SwitchResult {
  transactionId: string;
  rrn: string;
  stan: string;
  approved: boolean;
  responseCode: string;
  responseMessage: string;
  authCode?: string | null;
  amountMinor: number;
  currency: string;
  panMasked?: string | null;
  cardScheme?: string | null;
  acquirerCode?: string | null;
  acquirerRef?: string | null;
  emvResponse?: string | null;
  balanceMinor?: number | null;
  txnType: TxnType;
  requestedAt: string;
  respondedAt: string;
  batchNumber?: number | null;
  additional?: Record<string, unknown>;
}

export function toResult(txn: Transaction, message: string, extra: Partial<SwitchResult> = {}): SwitchResult {
  return {
    transactionId: txn.id,
    rrn: txn.rrn,
    stan: txn.stan,
    approved: txn.status === 'APPROVED',
    responseCode: txn.response_code ?? '96',
    responseMessage: message,
    authCode: txn.auth_code,
    amountMinor: txn.amount_minor,
    currency: txn.currency,
    panMasked: txn.pan_masked,
    cardScheme: txn.card_scheme,
    acquirerCode: txn.acquirer_code,
    acquirerRef: txn.acquirer_ref,
    emvResponse: txn.emv_response,
    txnType: txn.txn_type,
    requestedAt: txn.requested_at.toISOString(),
    respondedAt: (txn.responded_at ?? new Date()).toISOString(),
    ...extra,
  };
}
