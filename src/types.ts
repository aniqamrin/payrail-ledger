export const ProxyTypes = {
  MOBILE: "MOBILE",
  NRIC: "NRIC",
  BRN: "BRN",
} as const;

export type ProxyType = (typeof ProxyTypes)[keyof typeof ProxyTypes];

export interface Account {
  id: string;
  ownerName: string;
  bic: string;
  balanceSen: number;
  allowNegative: boolean;
  createdAt: string;
}

export interface CreateAccountInput {
  id: string;
  ownerName: string;
  bic: string;
  initialBalanceSen?: number;
  allowNegative?: boolean;
}

export interface ProxyRecord {
  proxyType: ProxyType;
  proxyValue: string;
  accountId: string;
  createdAt: string;
}

export interface RegisterProxyInput {
  proxyType: ProxyType;
  proxyValue: string;
  accountId: string;
}

export interface CreditorProxyRef {
  proxyType: ProxyType;
  proxyValue: string;
}

export interface TransferRequest {
  uetr?: string;
  debtorAccountId: string;
  creditorAccountId?: string;
  creditorProxy?: CreditorProxyRef;
  amountSen: number;
  currency: "MYR";
  remittanceInfo?: string;
}

export interface TransferResponse {
  transferId: string;
  uetr: string;
  status: "SETTLED" | "REVERSED";
  debtorAccountId: string;
  creditorAccountId: string;
  amountSen: number;
  currency: "MYR";
  debtorBalanceSen: number;
  creditorBalanceSen: number;
  createdAt: string;
  idempotentReplay: boolean;
  riskAlertIds: string[];
}

export interface ReversalResponse {
  reversalId: string;
  originalTransferId: string;
  uetr: string;
  status: "REVERSED";
  amountSen: number;
  reason: string;
  createdAt: string;
  idempotentReplay: boolean;
}

export interface LedgerEntry {
  id: string;
  journalId: string;
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountSen: number;
  createdAt: string;
}

export interface OutboxEvent {
  id: string;
  aggregateId: string;
  eventType: string;
  payloadJson: string;
  status: "PENDING" | "RETRY" | "DELIVERED" | "DEAD_LETTER";
  attempts: number;
  nextRetryAt: string | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface AuditRecord {
  seq: number;
  eventType: string;
  actor: string;
  correlationId: string;
  payloadJson: string;
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

export interface RiskAlert {
  id: string;
  transferId: string;
  ruleCode: "VELOCITY_BURST" | "FAN_IN_MULE" | "HIGH_VALUE_THRESHOLD";
  severity: "MEDIUM" | "HIGH";
  accountId: string;
  detailsJson: string;
  createdAt: string;
}

export interface SettlementRecord {
  uetr: string;
  amountSen: number;
  currency: string;
  status: string;
}

export type ReconciliationCategory =
  | "MATCHED"
  | "MISSING_IN_LEDGER"
  | "MISSING_IN_SETTLEMENT"
  | "AMOUNT_MISMATCH"
  | "STATUS_MISMATCH";

export interface ReconciliationDiscrepancy {
  uetr: string;
  category: Exclude<ReconciliationCategory, "MATCHED">;
  ledgerAmountSen: number | null;
  settlementAmountSen: number | null;
  ledgerStatus: string | null;
  settlementStatus: string | null;
  varianceSen: number;
}

export interface ReconciliationReport {
  runId: string;
  createdAt: string;
  totalSettlementRecords: number;
  totalLedgerTransactions: number;
  matchedCount: number;
  discrepancies: ReconciliationDiscrepancy[];
  netVarianceSen: number;
}

export interface InvariantReport {
  ok: boolean;
  totalDebitsSen: number;
  totalCreditsSen: number;
  unbalancedJournals: string[];
  accountDrifts: Array<{ accountId: string; storedSen: number; computedSen: number }>;
  auditChainValid: boolean;
  auditBrokenAtSeq: number | null;
}
