-- Settlement / reconciliation support.
CREATE TABLE IF NOT EXISTS settlements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acquirer_pk    uuid REFERENCES acquirers(id) ON DELETE SET NULL,
  merchant_pk    uuid REFERENCES merchants(id) ON DELETE SET NULL,
  business_date  date NOT NULL,
  currency       char(3) NOT NULL,
  sale_count     integer NOT NULL DEFAULT 0,
  sale_amount    bigint  NOT NULL DEFAULT 0,
  refund_count   integer NOT NULL DEFAULT 0,
  refund_amount  bigint  NOT NULL DEFAULT 0,
  net_amount     bigint  NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RECONCILED','DISPUTED')),
  detail         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (acquirer_pk, merchant_pk, business_date, currency)
);
CREATE INDEX IF NOT EXISTS settlements_date_idx ON settlements(business_date DESC);
