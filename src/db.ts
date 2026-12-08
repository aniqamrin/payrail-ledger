import { DatabaseSync } from "node:sqlite";

export function initDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      owner_name TEXT NOT NULL,
      bic TEXT NOT NULL,
      balance_sen INTEGER NOT NULL DEFAULT 0,
      allow_negative INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS proxy_registry (
      proxy_type TEXT NOT NULL CHECK (proxy_type IN ('MOBILE', 'NRIC', 'BRN')),
      proxy_value TEXT NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      created_at TEXT NOT NULL,
      PRIMARY KEY (proxy_type, proxy_value)
    );

    CREATE TABLE IF NOT EXISTS journal_transactions (
      id TEXT PRIMARY KEY,
      uetr TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('FUNDING', 'TRANSFER', 'REVERSAL')),
      status TEXT NOT NULL CHECK (status IN ('SETTLED', 'REVERSED')),
      debtor_account_id TEXT NOT NULL REFERENCES accounts(id),
      creditor_account_id TEXT NOT NULL REFERENCES accounts(id),
      amount_sen INTEGER NOT NULL CHECK (amount_sen > 0),
      currency TEXT NOT NULL CHECK (currency = 'MYR'),
      remittance_info TEXT NOT NULL DEFAULT '',
      reversed_of_id TEXT UNIQUE REFERENCES journal_transactions(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      journal_id TEXT NOT NULL REFERENCES journal_transactions(id),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
      amount_sen INTEGER NOT NULL CHECK (amount_sen > 0),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idempotency_key TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('COMPLETED')),
      response_status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbox_events (
      id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRY', 'DELIVERED', 'DEAD_LETTER')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS risk_alerts (
      id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES journal_transactions(id),
      rule_code TEXT NOT NULL CHECK (rule_code IN ('VELOCITY_BURST', 'FAN_IN_MULE', 'HIGH_VALUE_THRESHOLD')),
      severity TEXT NOT NULL CHECK (severity IN ('MEDIUM', 'HIGH')),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reconciliation_runs (
      id TEXT PRIMARY KEY,
      total_settlement_records INTEGER NOT NULL,
      total_ledger_transactions INTEGER NOT NULL,
      matched_count INTEGER NOT NULL,
      discrepancy_count INTEGER NOT NULL,
      net_variance_sen INTEGER NOT NULL,
      report_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries(account_id);
    CREATE INDEX IF NOT EXISTS idx_ledger_entries_journal ON ledger_entries(journal_id);
    CREATE INDEX IF NOT EXISTS idx_journal_debtor_time ON journal_transactions(debtor_account_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_journal_creditor_time ON journal_transactions(creditor_account_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_events(status, next_retry_at);

    -- Enforce true database-level append-only immutability on financial & audit rows
    CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_update
    BEFORE UPDATE ON ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'immutable table: updates/deletes forbidden');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_delete
    BEFORE DELETE ON ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'immutable table: updates/deletes forbidden');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'immutable table: updates/deletes forbidden');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_delete
    BEFORE DELETE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'immutable table: updates/deletes forbidden');
    END;
  `);

  // Ensure SYSTEM_RESERVE exists so initial account funding obeys double-entry invariants
  const existingReserve = db
    .prepare("SELECT id FROM accounts WHERE id = 'SYSTEM_RESERVE'")
    .get() as { id: string } | undefined;

  if (!existingReserve) {
    db.prepare(
      `INSERT INTO accounts (id, owner_name, bic, balance_sen, allow_negative, created_at)
       VALUES ('SYSTEM_RESERVE', 'PayRail Clearing Reserve', 'PAYRMYKL', 0, 1, ?)`,
    ).run(new Date().toISOString());
  }

  return db;
}
