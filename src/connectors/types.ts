import type { TxnType } from '../store/types.js';

/** What the switch hands an acquirer connector. PAN/PIN are in-memory only. */
export interface AcquirerRequest {
  txnId: string;
  rrn: string;
  stan: string;
  txnType: TxnType;
  processingCode: string;
  amountMinor: number;
  cashbackMinor: number;
  currency: string;
  pan: string;
  expiry?: string;
  track2?: string;
  entryMode: string;
  posConditionCode: string;
  /** PIN block already translated to the acquirer zone key. */
  pinBlock?: string;
  emvData?: string;
  terminalId: string;
  merchantId: string;
  merchantName: string;
  mcc: string;
  localDate: string;
  localTime: string;
  originalRrn?: string;
  originalStan?: string;
  originalAmountMinor?: number;
  reference?: string;
  isReversal?: boolean;
  reversalReason?: string;
}

export interface AcquirerResponse {
  responseCode: string;
  authCode?: string | null;
  acquirerRef?: string | null;
  emvResponse?: string | null;
  balanceMinor?: number | null;
  raw?: Record<string, string>;
}

export interface AcquirerConnector {
  readonly code: string;
  readonly name: string;
  /** Authorisation / financial request. Throws SwitchError on transport failure. */
  send(request: AcquirerRequest): Promise<AcquirerResponse>;
  /** Reversal (0400). Must be idempotent on the acquirer side. */
  reverse(request: AcquirerRequest): Promise<AcquirerResponse>;
  /** Batch settlement advice (0500). Optional per acquirer. */
  settle?(request: {
    terminalId: string; merchantId: string; batchNumber: number; currency: string;
    saleCount: number; saleAmount: number; refundCount: number; refundAmount: number;
  }): Promise<AcquirerResponse>;
  isHealthy(): Promise<boolean>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
