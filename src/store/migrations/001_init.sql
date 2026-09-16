-- Payment switch core schema.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS merchants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    varchar(15) NOT NULL UNIQUE,
  name           text        NOT NULL,
  mcc            char(4)     NOT NULL DEFAULT '5999',
  country_code   char(3)     NOT NULL DEFAULT '818',
  currency       char(3)     NOT NULL DEFAULT '818',
  city           text        NOT NULL DEFAULT '',
  status         text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  settings       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS terminals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  terminal_id    varchar(8)  NOT NULL UNIQUE,
  merchant_pk    uuid        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
  serial_number  text        NOT NULL DEFAULT '',
  status         text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DECOMMISSIONED')),
  api_key_index  text        UNIQUE,
  api_key_enc    text,
  hmac_secret_enc text,
  capabilities   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  allowed_cidrs  text[]      NOT NULL DEFAULT '{}',
  require_mac    boolean     NOT NULL DEFAULT false,
  require_pin    boolean     NOT NULL DEFAULT false,
  max_amount_minor bigint    NOT NULL DEFAULT 100000000,
  current_batch  integer     NOT NULL DEFAULT 1,
  last_seen_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS terminals_merchant_idx ON terminals(merchant_pk);

CREATE TABLE IF NOT EXISTS terminal_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  terminal_pk  uuid NOT NULL REFERENCES terminals(id) ON DELETE CASCADE,
  key_type     text NOT NULL CHECK (key_type IN ('TMK','TPK','TAK')),
  wrapped_key  text NOT NULL,
  kcv          char(6) NOT NULL,
  version      integer NOT NULL DEFAULT 1,
  status       text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RETIRED')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  retired_at   timestamptz,
  UNIQUE (terminal_pk, key_type, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS terminal_keys_active_idx
  ON terminal_keys(terminal_pk, key_type) WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS acquirers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  connector   text NOT NULL CHECK (connector IN ('iso8583','http','simulator')),
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  timeout_ms  integer NOT NULL DEFAULT 25000,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bin_routes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bin_low     varchar(19) NOT NULL,
  bin_high    varchar(19) NOT NULL,
  scheme      text,
  currency    char(3),
  acquirer_pk uuid NOT NULL REFERENCES acquirers(id) ON DELETE CASCADE,
  priority    integer NOT NULL DEFAULT 100,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (length(bin_low) = length(bin_high))
);
CREATE INDEX IF NOT EXISTS bin_routes_lookup_idx ON bin_routes(enabled, bin_low, bin_high);

CREATE TABLE IF NOT EXISTS card_vault (
  token        text PRIMARY KEY,
  pan_index    text NOT NULL UNIQUE,
  pan_enc      text,
  pan_masked   varchar(19) NOT NULL,
  first6       char(6) NOT NULL,
  last4        char(4) NOT NULL,
  scheme       text NOT NULL DEFAULT 'UNKNOWN',
  expiry_enc   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS batches (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  terminal_pk  uuid NOT NULL REFERENCES terminals(id) ON DELETE CASCADE,
  terminal_id  varchar(8) NOT NULL,
  batch_number integer NOT NULL,
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSING','CLOSED')),
  totals       jsonb NOT NULL DEFAULT '{}'::jsonb,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  closed_at    timestamptz,
  UNIQUE (terminal_pk, batch_number)
);
CREATE UNIQUE INDEX IF NOT EXISTS batches_open_idx ON batches(terminal_pk) WHERE status <> 'CLOSED';

CREATE TABLE IF NOT EXISTS transactions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rrn              char(12) NOT NULL UNIQUE,
  stan             char(6)  NOT NULL,
  channel          text     NOT NULL CHECK (channel IN ('ISO8583','REST','INTERNAL')),
  mti              char(4),
  processing_code  char(6),
  txn_type         text NOT NULL CHECK (txn_type IN
                    ('PURCHASE','REFUND','VOID','REVERSAL','PREAUTH','CAPTURE',
                     'BALANCE_INQUIRY','CASH_ADVANCE','PURCHASE_CASHBACK','SETTLEMENT')),
  status           text NOT NULL DEFAULT 'PENDING' CHECK (status IN
                    ('PENDING','APPROVED','DECLINED','REVERSED','VOIDED','FAILED','TIMEOUT')),
  terminal_pk      uuid REFERENCES terminals(id) ON DELETE SET NULL,
  terminal_id      varchar(8) NOT NULL,
  merchant_pk      uuid REFERENCES merchants(id) ON DELETE SET NULL,
  merchant_id      varchar(15) NOT NULL DEFAULT '',
  amount_minor     bigint NOT NULL DEFAULT 0,
  cashback_minor   bigint NOT NULL DEFAULT 0,
  currency         char(3) NOT NULL,
  card_token       text REFERENCES card_vault(token) ON DELETE SET NULL,
  pan_masked       varchar(19),
  card_scheme      text,
  entry_mode       varchar(3),
  acquirer_pk      uuid REFERENCES acquirers(id) ON DELETE SET NULL,
  acquirer_code    text,
  acquirer_ref     text,
  auth_code        varchar(6),
  response_code    char(2),
  response_message text,
  original_txn_id  uuid REFERENCES transactions(id) ON DELETE SET NULL,
  reversal_state   text NOT NULL DEFAULT 'NONE' CHECK (reversal_state IN ('NONE','PENDING','SENT','FAILED')),
  reversal_attempts integer NOT NULL DEFAULT 0,
  reversal_reason  text,
  next_reversal_at timestamptz,
  batch_id         uuid REFERENCES batches(id) ON DELETE SET NULL,
  idempotency_key  text,
  request_hash     text,
  local_date       char(4),
  local_time       char(6),
  business_date    date NOT NULL,
  emv_response     text,
  additional       jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_at     timestamptz NOT NULL DEFAULT now(),
  responded_at     timestamptz,
  latency_ms       integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
-- Duplicate detection: a terminal may not reuse a STAN within the same business day.
CREATE UNIQUE INDEX IF NOT EXISTS transactions_stan_idx
  ON transactions(terminal_id, stan, business_date);
CREATE UNIQUE INDEX IF NOT EXISTS transactions_idempotency_idx
  ON transactions(terminal_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS transactions_terminal_time_idx ON transactions(terminal_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS transactions_merchant_time_idx ON transactions(merchant_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS transactions_batch_idx ON transactions(batch_id);
CREATE INDEX IF NOT EXISTS transactions_original_idx ON transactions(original_txn_id);
CREATE INDEX IF NOT EXISTS transactions_card_idx ON transactions(card_token, requested_at DESC);
CREATE INDEX IF NOT EXISTS transactions_reversal_idx
  ON transactions(next_reversal_at) WHERE reversal_state = 'PENDING';

CREATE TABLE IF NOT EXISTS transaction_events (
  id         bigserial PRIMARY KEY,
  txn_id     uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  event      text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transaction_events_txn_idx ON transaction_events(txn_id, created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  actor      text NOT NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip         inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log(entity, entity_id, created_at DESC);

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['merchants','terminals','acquirers','transactions'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_updated_at ON %I', t, t);
    EXECUTE format(
      'CREATE TRIGGER %I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END $$;
