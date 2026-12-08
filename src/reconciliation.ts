import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ValidationError } from "./ledger.ts";
import type { ReconciliationDiscrepancy, ReconciliationReport, SettlementRecord } from "./types.ts";

export function parseSettlementCsv(csvText: string): SettlementRecord[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return [];
  }

  const startIdx = lines[0].toLowerCase().startsWith("uetr,") ? 1 : 0;
  const records: SettlementRecord[] = [];

  for (let i = startIdx; i < lines.length; i += 1) {
    const parts = lines[i].split(",").map((p) => p.trim());
    if (parts.length < 4) {
      throw new ValidationError(`Invalid CSV row at line ${i + 1}: expected uetr,amount_sen,currency,status`);
    }
    const amountSen = Number(parts[1]);
    if (!Number.isInteger(amountSen) || amountSen <= 0) {
      throw new ValidationError(`Invalid amount_sen at line ${i + 1}`);
    }
    records.push({
      uetr: parts[0],
      amountSen,
      currency: parts[2],
      status: parts[3],
    });
  }

  return records;
}

export function reconcileSettlement(db: DatabaseSync, records: SettlementRecord[]): ReconciliationReport {
  const ledgerRows = db
    .prepare(
      `SELECT uetr, amount_sen, currency, status
       FROM journal_transactions
       WHERE kind = 'TRANSFER'`,
    )
    .all() as Array<{ uetr: string; amount_sen: number; currency: string; status: string }>;

  const ledgerByUetr = new Map(ledgerRows.map((r) => [r.uetr, r]));
  const settlementByUetr = new Map(records.map((r) => [r.uetr, r]));

  const discrepancies: ReconciliationDiscrepancy[] = [];
  let matchedCount = 0;
  let netVarianceSen = 0;

  for (const s of records) {
    const l = ledgerByUetr.get(s.uetr);
    if (!l) {
      const variance = -s.amountSen;
      netVarianceSen += variance;
      discrepancies.push({
        uetr: s.uetr,
        category: "MISSING_IN_LEDGER",
        ledgerAmountSen: null,
        settlementAmountSen: s.amountSen,
        ledgerStatus: null,
        settlementStatus: s.status,
        varianceSen: variance,
      });
      continue;
    }

    if (l.amount_sen !== s.amountSen) {
      const variance = l.amount_sen - s.amountSen;
      netVarianceSen += variance;
      discrepancies.push({
        uetr: s.uetr,
        category: "AMOUNT_MISMATCH",
        ledgerAmountSen: l.amount_sen,
        settlementAmountSen: s.amountSen,
        ledgerStatus: l.status,
        settlementStatus: s.status,
        varianceSen: variance,
      });
      continue;
    }

    if (l.status !== s.status) {
      discrepancies.push({
        uetr: s.uetr,
        category: "STATUS_MISMATCH",
        ledgerAmountSen: l.amount_sen,
        settlementAmountSen: s.amountSen,
        ledgerStatus: l.status,
        settlementStatus: s.status,
        varianceSen: 0,
      });
      continue;
    }

    matchedCount += 1;
  }

  for (const l of ledgerRows) {
    if (!settlementByUetr.has(l.uetr)) {
      const variance = l.amount_sen;
      netVarianceSen += variance;
      discrepancies.push({
        uetr: l.uetr,
        category: "MISSING_IN_SETTLEMENT",
        ledgerAmountSen: l.amount_sen,
        settlementAmountSen: null,
        ledgerStatus: l.status,
        settlementStatus: null,
        varianceSen: variance,
      });
    }
  }

  const runId = `rec_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const report: ReconciliationReport = {
    runId,
    createdAt,
    totalSettlementRecords: records.length,
    totalLedgerTransactions: ledgerRows.length,
    matchedCount,
    discrepancies,
    netVarianceSen,
  };

  db.prepare(
    `INSERT INTO reconciliation_runs
     (id, total_settlement_records, total_ledger_transactions, matched_count, discrepancy_count, net_variance_sen, report_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    records.length,
    ledgerRows.length,
    matchedCount,
    discrepancies.length,
    netVarianceSen,
    JSON.stringify(report),
    createdAt,
  );

  return report;
}
