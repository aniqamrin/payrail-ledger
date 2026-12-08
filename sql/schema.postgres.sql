-- Production PostgreSQL 16 schema mirror for PayRail Ledger
-- Demonstrates BIGSERIAL/BIGINT sen storage, strict constraints, row-locking notes,
-- and database-level append-only immutability triggers.

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  owner_name TEXT NOT NULL,
  bic VARCHAR(11) NOT NULL,
  balance_sen BIGINT NOT NULL DEFAULT 0,
  allow_negative BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS proxy_registry (
  proxy_type TEXT NOT NULL CHECK (proxy_type IN ('MOBILE', 'NRIC', 'BRN')),
  proxy_value TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (proxy_type, proxy_value)
);

CREATE TABLE IF NOT EXISTS journal_transactions (
  id TEXT PRIMARY KEY,
  uetr UUID NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('FUNDING', 'TRANSFER', 'REVERSAL')),
  status TEXT NOT NULL CHECK (status IN ('SETTLED', 'REVERSED')),
  debtor_account_id TEXT NOT NULL REFERENCES accounts(id),
  creditor_account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_sen BIGINT NOT NULL CHECK (amount_sen > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'MYR'),
  remittance_info VARCHAR(140) NOT NULL DEFAULT '',
  reversed_of_id TEXT UNIQUE REFERENCES journal_transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  journal_id TEXT NOT NULL REFERENCES journal_transactions(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_sen BIGINT NOT NULL CHECK (amount_sen > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key TEXT PRIMARY KEY,
  request_hash CHAR(64) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('COMPLETED')),
  response_status INTEGER NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRY', 'DELIVERED', 'DEAD_LETTER')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  prev_hash CHAR(64) NOT NULL,
  entry_hash CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS risk_alerts (
  id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES journal_transactions(id),
  rule_code TEXT NOT NULL CHECK (rule_code IN ('VELOCITY_BURST', 'FAN_IN_MULE', 'HIGH_VALUE_THRESHOLD')),
  severity TEXT NOT NULL CHECK (severity IN ('MEDIUM', 'HIGH')),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  details_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id TEXT PRIMARY KEY,
  total_settlement_records INTEGER NOT NULL,
  total_ledger_transactions INTEGER NOT NULL,
  matched_count INTEGER NOT NULL,
  discrepancy_count INTEGER NOT NULL,
  net_variance_sen BIGINT NOT NULL,
  report_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Concurrency note:
-- In PostgreSQL multi-instance deployments, acquire account locks in deterministic
-- ascending ID order (`SELECT id, balance_sen FROM accounts WHERE id IN ($1, $2) ORDER BY id FOR UPDATE`)
-- inside `READ COMMITTED` or `SERIALIZABLE` transactions to eliminate AB-BA deadlocks.

CREATE OR REPLACE FUNCTION forbid_immutable_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'immutable table %: % forbidden', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_immutable_mutation();

DROP TRIGGER IF EXISTS trg_audit_log_immutable ON audit_log;
CREATE TRIGGER trg_audit_log_immutable
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_immutable_mutation();
