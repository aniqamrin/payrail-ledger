import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MetricsRegistry } from "./metrics.ts";
import { sanitizeObjectForAudit } from "./pii.ts";
import type {
  Account,
  CreateAccountInput,
  InvariantReport,
  ProxyRecord,
  RegisterProxyInput,
  ReversalResponse,
  RiskAlert,
  TransferRequest,
  TransferResponse,
} from "./types.ts";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(400, "VALIDATION_ERROR", message);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(404, "NOT_FOUND", message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, "CONFLICT", message);
  }
}

export class InsufficientFundsError extends AppError {
  constructor(message: string) {
    super(422, "INSUFFICIENT_FUNDS", message);
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

const GENESIS_HASH = "0".repeat(64);
const HIGH_VALUE_THRESHOLD_SEN = 500_000; // RM 5,000.00
const VELOCITY_BURST_COUNT = 5;
const FAN_IN_DISTINCT_SENDERS = 3;

export class PayRailLedger {
  public readonly db: DatabaseSync;
  public readonly metrics: MetricsRegistry;

  constructor(db: DatabaseSync, metrics?: MetricsRegistry) {
    this.db = db;
    this.metrics = metrics ?? new MetricsRegistry();
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if transaction already closed
      }
      throw err;
    }
  }

  private appendAuditLog(
    eventType: string,
    actor: string,
    correlationId: string,
    payload: Record<string, unknown>,
    createdAt: string,
  ): void {
    const lastRow = this.db
      .prepare("SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1")
      .get() as { entry_hash: string } | undefined;

    const prevHash = lastRow ? lastRow.entry_hash : GENESIS_HASH;
    const sanitized = sanitizeObjectForAudit(payload);
    const payloadJson = canonicalJson(sanitized);
    const entryHash = sha256Hex(`${prevHash}|${payloadJson}`);

    this.db
      .prepare(
        `INSERT INTO audit_log (event_type, actor, correlation_id, payload_json, prev_hash, entry_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(eventType, actor, correlationId, payloadJson, prevHash, entryHash, createdAt);
  }

  private insertBalancedPair(
    journalId: string,
    debitAccountId: string,
    creditAccountId: string,
    amountSen: number,
    createdAt: string,
  ): void {
    const insertEntry = this.db.prepare(
      `INSERT INTO ledger_entries (id, journal_id, account_id, direction, amount_sen, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertEntry.run(`le_${randomUUID()}`, journalId, debitAccountId, "DEBIT", amountSen, createdAt);
    insertEntry.run(`le_${randomUUID()}`, journalId, creditAccountId, "CREDIT", amountSen, createdAt);

    this.db
      .prepare("UPDATE accounts SET balance_sen = balance_sen - ? WHERE id = ?")
      .run(amountSen, debitAccountId);
    this.db
      .prepare("UPDATE accounts SET balance_sen = balance_sen + ? WHERE id = ?")
      .run(amountSen, creditAccountId);
  }

  public createAccount(input: CreateAccountInput): Account {
    if (!input.id || !input.id.trim()) {
      throw new ValidationError("Account id is required");
    }
    if (!input.ownerName || !input.ownerName.trim()) {
      throw new ValidationError("ownerName is required");
    }
    if (!input.bic || !input.bic.trim()) {
      throw new ValidationError("bic is required");
    }
    const initialBalanceSen = input.initialBalanceSen ?? 0;
    if (!Number.isInteger(initialBalanceSen) || initialBalanceSen < 0) {
      throw new ValidationError("initialBalanceSen must be a non-negative integer");
    }

    return this.runInTransaction(() => {
      const exists = this.db
        .prepare("SELECT id FROM accounts WHERE id = ?")
        .get(input.id) as { id: string } | undefined;
      if (exists) {
        throw new ConflictError(`Account '${input.id}' already exists`);
      }

      const now = new Date().toISOString();
      const allowNegative = input.allowNegative ? 1 : 0;

      this.db
        .prepare(
          `INSERT INTO accounts (id, owner_name, bic, balance_sen, allow_negative, created_at)
           VALUES (?, ?, ?, 0, ?, ?)`,
        )
        .run(input.id.trim(), input.ownerName.trim(), input.bic.trim(), allowNegative, now);

      if (initialBalanceSen > 0) {
        const journalId = `jnl_${randomUUID()}`;
        const uetr = randomUUID();
        this.db
          .prepare(
            `INSERT INTO journal_transactions
             (id, uetr, kind, status, debtor_account_id, creditor_account_id, amount_sen, currency, remittance_info, created_at)
             VALUES (?, ?, 'FUNDING', 'SETTLED', 'SYSTEM_RESERVE', ?, ?, 'MYR', 'Initial account funding', ?)`,
          )
          .run(journalId, uetr, input.id.trim(), initialBalanceSen, now);

        this.insertBalancedPair(journalId, "SYSTEM_RESERVE", input.id.trim(), initialBalanceSen, now);
      }

      this.appendAuditLog(
        "ACCOUNT_CREATED",
        "api",
        input.id,
        { accountId: input.id, ownerName: input.ownerName, bic: input.bic, initialBalanceSen },
        now,
      );

      return this.getAccount(input.id.trim());
    });
  }

  public getAccount(accountId: string): Account {
    const row = this.db
      .prepare(
        `SELECT id, owner_name, bic, balance_sen, allow_negative, created_at
         FROM accounts WHERE id = ?`,
      )
      .get(accountId) as
      | {
          id: string;
          owner_name: string;
          bic: string;
          balance_sen: number;
          allow_negative: number;
          created_at: string;
        }
      | undefined;

    if (!row) {
      throw new NotFoundError(`Account '${accountId}' not found`);
    }

    return {
      id: row.id,
      ownerName: row.owner_name,
      bic: row.bic,
      balanceSen: row.balance_sen,
      allowNegative: row.allow_negative === 1,
      createdAt: row.created_at,
    };
  }

  public registerProxy(input: RegisterProxyInput): ProxyRecord {
    if (!["MOBILE", "NRIC", "BRN"].includes(input.proxyType)) {
      throw new ValidationError("proxyType must be MOBILE, NRIC, or BRN");
    }
    if (!input.proxyValue || !input.proxyValue.trim()) {
      throw new ValidationError("proxyValue is required");
    }
    if (!input.accountId || !input.accountId.trim()) {
      throw new ValidationError("accountId is required");
    }

    return this.runInTransaction(() => {
      this.getAccount(input.accountId.trim());
      const existing = this.db
        .prepare("SELECT account_id FROM proxy_registry WHERE proxy_type = ? AND proxy_value = ?")
        .get(input.proxyType, input.proxyValue.trim()) as { account_id: string } | undefined;

      if (existing) {
        throw new ConflictError(`Proxy ${input.proxyType}:${input.proxyValue} is already registered`);
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO proxy_registry (proxy_type, proxy_value, account_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(input.proxyType, input.proxyValue.trim(), input.accountId.trim(), now);

      this.appendAuditLog(
        "PROXY_REGISTERED",
        "api",
        input.accountId,
        { proxyType: input.proxyType, proxyValue: input.proxyValue, accountId: input.accountId },
        now,
      );

      return {
        proxyType: input.proxyType,
        proxyValue: input.proxyValue.trim(),
        accountId: input.accountId.trim(),
        createdAt: now,
      };
    });
  }

  public postTransfer(idempotencyKey: string, req: TransferRequest): TransferResponse {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new ValidationError("Idempotency-Key header is required");
    }
    if (!req.debtorAccountId || !req.debtorAccountId.trim()) {
      throw new ValidationError("debtorAccountId is required");
    }
    if (!req.creditorAccountId && !req.creditorProxy) {
      throw new ValidationError("Either creditorAccountId or creditorProxy is required");
    }
    if (!Number.isInteger(req.amountSen) || req.amountSen <= 0) {
      throw new ValidationError("amountSen must be a positive integer");
    }
    if (req.currency !== "MYR") {
      throw new ValidationError("Only MYR currency is supported");
    }

    const normalizedKey = `transfer:${idempotencyKey.trim()}`;
    const requestHash = sha256Hex(
      canonicalJson({
        debtorAccountId: req.debtorAccountId.trim(),
        creditorAccountId: req.creditorAccountId?.trim(),
        creditorProxy: req.creditorProxy
          ? {
              proxyType: req.creditorProxy.proxyType,
              proxyValue: req.creditorProxy.proxyValue.trim(),
            }
          : undefined,
        amountSen: req.amountSen,
        currency: req.currency,
        remittanceInfo: req.remittanceInfo ?? "",
      }),
    );

    return this.runInTransaction(() => {
      const existingIdem = this.db
        .prepare("SELECT request_hash, response_json FROM idempotency_keys WHERE idempotency_key = ?")
        .get(normalizedKey) as { request_hash: string; response_json: string } | undefined;

      if (existingIdem) {
        if (existingIdem.request_hash !== requestHash) {
          throw new ConflictError("Idempotency-Key reused with a different request payload");
        }
        this.metrics.idempotencyReplaysTotal += 1;
        const cached = JSON.parse(existingIdem.response_json) as TransferResponse;
        return { ...cached, idempotentReplay: true };
      }

      let resolvedCreditorId = req.creditorAccountId?.trim() ?? "";
      if (req.creditorProxy) {
        const proxyRow = this.db
          .prepare("SELECT account_id FROM proxy_registry WHERE proxy_type = ? AND proxy_value = ?")
          .get(req.creditorProxy.proxyType, req.creditorProxy.proxyValue.trim()) as
          | { account_id: string }
          | undefined;
        if (!proxyRow) {
          throw new NotFoundError(
            `DuitNow proxy ${req.creditorProxy.proxyType}:${req.creditorProxy.proxyValue} not found`,
          );
        }
        resolvedCreditorId = proxyRow.account_id;
      }

      const debtor = this.getAccount(req.debtorAccountId.trim());
      const creditor = this.getAccount(resolvedCreditorId);

      if (debtor.id === creditor.id) {
        throw new ValidationError("debtorAccountId and creditorAccountId must differ");
      }

      if (!debtor.allowNegative && debtor.balanceSen < req.amountSen) {
        throw new InsufficientFundsError(
          `Insufficient funds in '${debtor.id}': balance=${debtor.balanceSen} sen, requested=${req.amountSen} sen`,
        );
      }

      const now = new Date().toISOString();
      const transferId = `tx_${randomUUID()}`;
      const uetr = req.uetr?.trim() || randomUUID();
      const remittanceInfo = (req.remittanceInfo ?? "").slice(0, 140);

      this.db
        .prepare(
          `INSERT INTO journal_transactions
           (id, uetr, kind, status, debtor_account_id, creditor_account_id, amount_sen, currency, remittance_info, created_at)
           VALUES (?, ?, 'TRANSFER', 'SETTLED', ?, ?, ?, 'MYR', ?, ?)`,
        )
        .run(transferId, uetr, debtor.id, creditor.id, req.amountSen, remittanceInfo, now);

      this.insertBalancedPair(transferId, debtor.id, creditor.id, req.amountSen, now);

      // Evaluate NFP-inspired real-time fraud/risk rules
      const riskAlertIds = this.evaluateRiskRules(transferId, debtor.id, creditor.id, req.amountSen, now);

      const updatedDebtor = this.getAccount(debtor.id);
      const updatedCreditor = this.getAccount(creditor.id);

      const response: TransferResponse = {
        transferId,
        uetr,
        status: "SETTLED",
        debtorAccountId: debtor.id,
        creditorAccountId: creditor.id,
        amountSen: req.amountSen,
        currency: "MYR",
        debtorBalanceSen: updatedDebtor.balanceSen,
        creditorBalanceSen: updatedCreditor.balanceSen,
        createdAt: now,
        idempotentReplay: false,
        riskAlertIds,
      };

      // Transactional Outbox event (never diverges from ledger commit)
      const outboxPayload = canonicalJson({
        eventId: `evt_${randomUUID()}`,
        eventType: "transfer.settled",
        transferId,
        uetr,
        debtorAccountId: debtor.id,
        creditorAccountId: creditor.id,
        amountSen: req.amountSen,
        currency: "MYR",
        riskAlertIds,
        occurredAt: now,
      });

      this.db
        .prepare(
          `INSERT INTO outbox_events (id, aggregate_id, event_type, payload_json, status, attempts, created_at)
           VALUES (?, ?, 'transfer.settled', ?, 'PENDING', 0, ?)`,
        )
        .run(`obx_${randomUUID()}`, transferId, outboxPayload, now);

      this.appendAuditLog(
        "TRANSFER_SETTLED",
        "api",
        uetr,
        {
          transferId,
          uetr,
          debtorAccountId: debtor.id,
          creditorAccountId: creditor.id,
          creditorProxyValue: req.creditorProxy?.proxyValue,
          amountSen: req.amountSen,
          riskAlertIds,
        },
        now,
      );

      this.db
        .prepare(
          `INSERT INTO idempotency_keys (idempotency_key, request_hash, status, response_status, response_json, created_at)
           VALUES (?, ?, 'COMPLETED', 201, ?, ?)`,
        )
        .run(normalizedKey, requestHash, JSON.stringify(response), now);

      this.metrics.transfersTotal += 1;
      return response;
    });
  }

  private evaluateRiskRules(
    transferId: string,
    debtorAccountId: string,
    creditorAccountId: string,
    amountSen: number,
    nowIso: string,
  ): string[] {
    const alertIds: string[] = [];
    const windowStartIso = new Date(Date.parse(nowIso) - 60_000).toISOString();

    const insertAlert = this.db.prepare(
      `INSERT INTO risk_alerts (id, transfer_id, rule_code, severity, account_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    // Rule 1: High-value single transfer
    if (amountSen >= HIGH_VALUE_THRESHOLD_SEN) {
      const id = `rsk_${randomUUID()}`;
      insertAlert.run(
        id,
        transferId,
        "HIGH_VALUE_THRESHOLD",
        "MEDIUM",
        debtorAccountId,
        JSON.stringify({ amountSen, thresholdSen: HIGH_VALUE_THRESHOLD_SEN }),
        nowIso,
      );
      alertIds.push(id);
      this.metrics.riskAlertsTotal += 1;
    }

    // Rule 2: Outbound velocity burst from same debtor within 60s
    const velocityRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM journal_transactions
         WHERE kind = 'TRANSFER' AND debtor_account_id = ? AND created_at >= ?`,
      )
      .get(debtorAccountId, windowStartIso) as { cnt: number };

    if (velocityRow.cnt >= VELOCITY_BURST_COUNT) {
      const id = `rsk_${randomUUID()}`;
      insertAlert.run(
        id,
        transferId,
        "VELOCITY_BURST",
        "HIGH",
        debtorAccountId,
        JSON.stringify({ transfersLast60s: velocityRow.cnt, threshold: VELOCITY_BURST_COUNT }),
        nowIso,
      );
      alertIds.push(id);
      this.metrics.riskAlertsTotal += 1;
    }

    // Rule 3: Multi-sender rapid fan-in to potential mule creditor within 60s
    const fanInRow = this.db
      .prepare(
        `SELECT COUNT(DISTINCT debtor_account_id) AS distinct_senders FROM journal_transactions
         WHERE kind = 'TRANSFER' AND creditor_account_id = ? AND created_at >= ?`,
      )
      .get(creditorAccountId, windowStartIso) as { distinct_senders: number };

    if (fanInRow.distinct_senders >= FAN_IN_DISTINCT_SENDERS) {
      const id = `rsk_${randomUUID()}`;
      insertAlert.run(
        id,
        transferId,
        "FAN_IN_MULE",
        "HIGH",
        creditorAccountId,
        JSON.stringify({ distinctSendersLast60s: fanInRow.distinct_senders, threshold: FAN_IN_DISTINCT_SENDERS }),
        nowIso,
      );
      alertIds.push(id);
      this.metrics.riskAlertsTotal += 1;
    }

    return alertIds;
  }

  public reverseTransfer(idempotencyKey: string, originalTransferId: string, reason: string): ReversalResponse {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new ValidationError("Idempotency-Key header is required");
    }
    if (!reason || !reason.trim()) {
      throw new ValidationError("Reversal reason is required");
    }

    const normalizedKey = `reversal:${originalTransferId}:${idempotencyKey.trim()}`;
    const requestHash = sha256Hex(canonicalJson({ originalTransferId, reason: reason.trim() }));

    return this.runInTransaction(() => {
      const existingIdem = this.db
        .prepare("SELECT request_hash, response_json FROM idempotency_keys WHERE idempotency_key = ?")
        .get(normalizedKey) as { request_hash: string; response_json: string } | undefined;

      if (existingIdem) {
        if (existingIdem.request_hash !== requestHash) {
          throw new ConflictError("Idempotency-Key reused with a different reversal payload");
        }
        this.metrics.idempotencyReplaysTotal += 1;
        const cached = JSON.parse(existingIdem.response_json) as ReversalResponse;
        return { ...cached, idempotentReplay: true };
      }

      const original = this.db
        .prepare(
          `SELECT id, uetr, kind, status, debtor_account_id, creditor_account_id, amount_sen
           FROM journal_transactions WHERE id = ?`,
        )
        .get(originalTransferId) as
        | {
            id: string;
            uetr: string;
            kind: string;
            status: string;
            debtor_account_id: string;
            creditor_account_id: string;
            amount_sen: number;
          }
        | undefined;

      if (!original || original.kind !== "TRANSFER") {
        throw new NotFoundError(`Transfer '${originalTransferId}' not found`);
      }

      if (original.status === "REVERSED") {
        throw new ConflictError(`Transfer '${originalTransferId}' has already been reversed`);
      }

      const creditor = this.getAccount(original.creditor_account_id);
      if (!creditor.allowNegative && creditor.balanceSen < original.amount_sen) {
        throw new InsufficientFundsError(
          `Creditor '${creditor.id}' lacks funds to process compensating reversal`,
        );
      }

      const now = new Date().toISOString();
      const reversalId = `rev_${randomUUID()}`;
      const reversalUetr = randomUUID();

      this.db
        .prepare("UPDATE journal_transactions SET status = 'REVERSED' WHERE id = ?")
        .run(original.id);

      this.db
        .prepare(
          `INSERT INTO journal_transactions
           (id, uetr, kind, status, debtor_account_id, creditor_account_id, amount_sen, currency, remittance_info, reversed_of_id, created_at)
           VALUES (?, ?, 'REVERSAL', 'SETTLED', ?, ?, ?, 'MYR', ?, ?, ?)`,
        )
        .run(
          reversalId,
          reversalUetr,
          original.creditor_account_id,
          original.debtor_account_id,
          original.amount_sen,
          `Reversal: ${reason.trim().slice(0, 120)}`,
          original.id,
          now,
        );

      // Compensating double-entry pair: never mutate original ledger_entries
      this.insertBalancedPair(
        reversalId,
        original.creditor_account_id,
        original.debtor_account_id,
        original.amount_sen,
        now,
      );

      const response: ReversalResponse = {
        reversalId,
        originalTransferId: original.id,
        uetr: reversalUetr,
        status: "REVERSED",
        amountSen: original.amount_sen,
        reason: reason.trim(),
        createdAt: now,
        idempotentReplay: false,
      };

      const outboxPayload = canonicalJson({
        eventId: `evt_${randomUUID()}`,
        eventType: "transfer.reversed",
        reversalId,
        originalTransferId: original.id,
        amountSen: original.amount_sen,
        reason: reason.trim(),
        occurredAt: now,
      });

      this.db
        .prepare(
          `INSERT INTO outbox_events (id, aggregate_id, event_type, payload_json, status, attempts, created_at)
           VALUES (?, ?, 'transfer.reversed', ?, 'PENDING', 0, ?)`,
        )
        .run(`obx_${randomUUID()}`, reversalId, outboxPayload, now);

      this.appendAuditLog(
        "TRANSFER_REVERSED",
        "api",
        original.uetr,
        { reversalId, originalTransferId: original.id, amountSen: original.amount_sen, reason: reason.trim() },
        now,
      );

      this.db
        .prepare(
          `INSERT INTO idempotency_keys (idempotency_key, request_hash, status, response_status, response_json, created_at)
           VALUES (?, ?, 'COMPLETED', 201, ?, ?)`,
        )
        .run(normalizedKey, requestHash, JSON.stringify(response), now);

      this.metrics.reversalsTotal += 1;
      return response;
    });
  }

  public listRiskAlerts(): RiskAlert[] {
    const rows = this.db
      .prepare(
        `SELECT id, transfer_id, rule_code, severity, account_id, details_json, created_at
         FROM risk_alerts ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: string;
      transfer_id: string;
      rule_code: "VELOCITY_BURST" | "FAN_IN_MULE" | "HIGH_VALUE_THRESHOLD";
      severity: "MEDIUM" | "HIGH";
      account_id: string;
      details_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      transferId: r.transfer_id,
      ruleCode: r.rule_code,
      severity: r.severity,
      accountId: r.account_id,
      detailsJson: r.details_json,
      createdAt: r.created_at,
    }));
  }

  public verifyInvariants(): InvariantReport {
    const totals = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_sen ELSE 0 END), 0) AS total_debits,
           COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_sen ELSE 0 END), 0) AS total_credits
         FROM ledger_entries`,
      )
      .get() as { total_debits: number; total_credits: number };

    const unbalancedRows = this.db
      .prepare(
        `SELECT journal_id
         FROM ledger_entries
         GROUP BY journal_id
         HAVING SUM(CASE WHEN direction = 'DEBIT' THEN amount_sen ELSE 0 END)
             != SUM(CASE WHEN direction = 'CREDIT' THEN amount_sen ELSE 0 END)`,
      )
      .all() as Array<{ journal_id: string }>;

    const driftRows = this.db
      .prepare(
        `SELECT a.id AS account_id, a.balance_sen AS stored_sen,
           COALESCE(SUM(CASE WHEN le.direction = 'CREDIT' THEN le.amount_sen
                             WHEN le.direction = 'DEBIT' THEN -le.amount_sen
                             ELSE 0 END), 0) AS computed_sen
         FROM accounts a
         LEFT JOIN ledger_entries le ON le.account_id = a.id
         GROUP BY a.id
         HAVING a.balance_sen != computed_sen`,
      )
      .all() as Array<{ account_id: string; stored_sen: number; computed_sen: number }>;

    const auditRows = this.db
      .prepare("SELECT seq, payload_json, prev_hash, entry_hash FROM audit_log ORDER BY seq ASC")
      .all() as Array<{ seq: number; payload_json: string; prev_hash: string; entry_hash: string }>;

    let auditChainValid = true;
    let auditBrokenAtSeq: number | null = null;
    let expectedPrev = GENESIS_HASH;

    for (const row of auditRows) {
      const expectedEntryHash = sha256Hex(`${expectedPrev}|${row.payload_json}`);
      if (row.prev_hash !== expectedPrev || row.entry_hash !== expectedEntryHash) {
        auditChainValid = false;
        auditBrokenAtSeq = row.seq;
        break;
      }
      expectedPrev = row.entry_hash;
    }

    const ok =
      totals.total_debits === totals.total_credits &&
      unbalancedRows.length === 0 &&
      driftRows.length === 0 &&
      auditChainValid;

    return {
      ok,
      totalDebitsSen: totals.total_debits,
      totalCreditsSen: totals.total_credits,
      unbalancedJournals: unbalancedRows.map((r) => r.journal_id),
      accountDrifts: driftRows.map((r) => ({
        accountId: r.account_id,
        storedSen: r.stored_sen,
        computedSen: r.computed_sen,
      })),
      auditChainValid,
      auditBrokenAtSeq,
    };
  }
}
