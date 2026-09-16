export type TerminalStatus = 'ACTIVE' | 'SUSPENDED' | 'DECOMMISSIONED';
export type TxnStatus = 'PENDING' | 'APPROVED' | 'DECLINED' | 'REVERSED' | 'VOIDED' | 'FAILED' | 'TIMEOUT';
export type ReversalState = 'NONE' | 'PENDING' | 'SENT' | 'FAILED';
export type Channel = 'ISO8583' | 'REST' | 'INTERNAL';
export type TxnType =
  | 'PURCHASE' | 'REFUND' | 'VOID' | 'REVERSAL' | 'PREAUTH' | 'CAPTURE'
  | 'BALANCE_INQUIRY' | 'CASH_ADVANCE' | 'PURCHASE_CASHBACK' | 'SETTLEMENT';

export interface Merchant {
  id: string;
  merchant_id: string;
  name: string;
  mcc: string;
  country_code: string;
  currency: string;
  city: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  settings: Record<string, unknown>;
}

export interface Terminal {
  id: string;
  terminal_id: string;
  merchant_pk: string;
  serial_number: string;
  status: TerminalStatus;
  api_key_index: string | null;
  hmac_secret_enc: string | null;
  capabilities: Record<string, unknown>;
  allowed_cidrs: string[];
  require_mac: boolean;
  require_pin: boolean;
  max_amount_minor: number;
  current_batch: number;
}

export interface TerminalWithMerchant extends Terminal {
  merchant: Merchant;
}

export interface TerminalKey {
  id: string;
  terminal_pk: string;
  key_type: 'TMK' | 'TPK' | 'TAK';
  wrapped_key: string;
  kcv: string;
  version: number;
  status: 'ACTIVE' | 'RETIRED';
}

export interface Acquirer {
  id: string;
  code: string;
  name: string;
  connector: 'iso8583' | 'http' | 'simulator';
  config: Record<string, unknown>;
  timeout_ms: number;
  enabled: boolean;
}

export interface BinRoute {
  id: string;
  bin_low: string;
  bin_high: string;
  scheme: string | null;
  currency: string | null;
  acquirer_pk: string;
  priority: number;
  enabled: boolean;
}

export interface CardRecord {
  token: string;
  pan_masked: string;
  first6: string;
  last4: string;
  scheme: string;
}

export interface Transaction {
  id: string;
  rrn: string;
  stan: string;
  channel: Channel;
  mti: string | null;
  processing_code: string | null;
  txn_type: TxnType;
  status: TxnStatus;
  terminal_pk: string | null;
  terminal_id: string;
  merchant_pk: string | null;
  merchant_id: string;
  amount_minor: number;
  cashback_minor: number;
  currency: string;
  card_token: string | null;
  pan_masked: string | null;
  card_scheme: string | null;
  entry_mode: string | null;
  acquirer_pk: string | null;
  acquirer_code: string | null;
  acquirer_ref: string | null;
  auth_code: string | null;
  response_code: string | null;
  response_message: string | null;
  original_txn_id: string | null;
  reversal_state: ReversalState;
  reversal_attempts: number;
  reversal_reason: string | null;
  next_reversal_at: Date | null;
  batch_id: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  local_date: string | null;
  local_time: string | null;
  business_date: string;
  emv_response: string | null;
  additional: Record<string, unknown>;
  requested_at: Date;
  responded_at: Date | null;
  latency_ms: number | null;
}

export interface Batch {
  id: string;
  terminal_pk: string;
  terminal_id: string;
  batch_number: number;
  status: 'OPEN' | 'CLOSING' | 'CLOSED';
  totals: Record<string, unknown>;
  opened_at: Date;
  closed_at: Date | null;
}
