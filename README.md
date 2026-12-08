# PayRail Ledger

A real-time retail payment switch, idempotent double-entry ledger, transactional outbox webhook dispatcher, settlement reconciliation engine, and NFP-inspired risk monitor designed around Malaysia's real-time payments architecture (DuitNow / RPP, ISO 20022, National Fraud Portal, and BNM RMiT operational resilience principles).

---

## Architecture Overview

```mermaid
flowchart LR
    Client["Participant / API Client\n(Idempotency-Key + UETR)"] --> HTTP["REST API Gateway\n(Node 24 TS / OpenAPI 3.1)"]
    HTTP --> Idem["Idempotency Guard\n(SHA-256 Request Hash)"]
    Idem --> Proxy["DuitNow Proxy Registry\n(MOBILE / NRIC / BRN)"]
    Proxy --> Ledger["Double-Entry Ledger Engine\n(Integer Sen · SQLite WAL / Postgres)"]
    Ledger --> Triggers["DB Immutability Triggers\n(No UPDATE / DELETE on Entries & Audit)"]
    Ledger --> Risk["NFP-Inspired Risk Rules\n(Velocity / Fan-In Mule / High-Value)"]
    Ledger --> Outbox["Transactional Outbox\n(Atomic Event Commit)"]
    Ledger --> Audit["Hash-Chained Audit Log\n(SHA-256 + PII Masking)"]
    Outbox --> Webhook["HMAC-SHA256 Webhook Dispatcher\n(Replay Window + DLQ)"]
    Recon["Settlement Reconciler\n(camt.054 CSV / JSON Diff)"] --> Ledger
    HTTP --> Metrics["Prometheus /metrics\n(p50 / p95 / p99 Latency)"]
```

---

## Core Engineering Guarantees

1. **Zero Double-Spends (`Idempotency-Key` State Machine):** Every `POST /v1/transfers` and `POST /v1/transfers/:id/reverse` hashes the canonical request body with SHA-256. Exact retries return the cached response (`200 OK`, `idempotentReplay: true`); reusing a key with different parameters is rejected with `409 Conflict`.
2. **Immutable Double-Entry Ledger (`SUM(Debits) === SUM(Credits)`):** Monetary values are stored strictly as integer **sen** (`1 RM = 100 sen`) to eliminate floating-point drift. Database triggers (`BEFORE UPDATE`, `BEFORE DELETE`) forbid mutating or deleting `ledger_entries` or `audit_log`. Corrections use atomic **compensating reversals** that append reversed journal entries.
3. **DuitNow-Style Proxy Routing & ISO 20022 Identifiers:** Supports `MOBILE`, `NRIC`, and `BRN` proxy resolution alongside ISO 20022 `UETR` correlation IDs and 140-character remittance info.
4. **Transactional Outbox & HMAC-SHA256 Replay-Protected Webhooks:** Payment events are persisted in `outbox_events` inside the exact same DB transaction as the ledger commit. Delivery signs `${timestampSec}.${payload}` with HMAC-SHA256, enforces a 300-second replay window using `crypto.timingSafeEqual`, retries with exponential backoff, and routes exhausted events to `DEAD_LETTER`.
5. **Automated Settlement Reconciliation:** Ingests external `camt.054`-style settlement CSV or JSON batches, diffs against internal `journal_transactions` by `UETR`, and surfaces `MISSING_IN_LEDGER`, `MISSING_IN_SETTLEMENT`, `AMOUNT_MISMATCH`, and `STATUS_MISMATCH` with exact sen variance.
6. **NFP-Inspired Real-Time Risk Telemetry & Tamper-Evident Audit Chain:** Flags outbound velocity bursts, multi-sender fan-in mule patterns, and high-value thresholds; chains every audit record via `SHA-256(prev_hash | payload_json)` with NRIC/mobile PII masking.

---

## Quick Start

**Requirements:** Node.js `>= 24.0.0` (uses built-in `node:sqlite`, `node:test`, and native TypeScript execution — zero external runtime dependencies).

```bash
# 1. Run full automated test suite (ledger invariants, 50-req concurrency, webhooks, reconciliation)
npm test

# 2. Run end-to-end payment + webhook + reconciliation demo
npm run demo

# 3. Start local HTTP API server (port 8080)
npm start
```

Or run the full containerized stack (App + PostgreSQL 16 + Prometheus):

```bash
docker compose up --build
```

---

## Key API Endpoints (see [`openapi.yaml`](./openapi.yaml))

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/accounts` | Create participant account (funded via `SYSTEM_RESERVE` double-entry) |
| `GET` | `/v1/accounts/:id` | Query live balance (in sen) |
| `POST` | `/v1/proxies` | Register `MOBILE`, `NRIC`, or `BRN` proxy mapping |
| `POST` | `/v1/transfers` | Execute idempotent MYR transfer (`Idempotency-Key` required) |
| `POST` | `/v1/transfers/:id/reverse` | Post atomic compensating reversal (`Idempotency-Key` required) |
| `POST` | `/v1/reconcile` | Reconcile `text/csv` or JSON settlement report against ledger |
| `GET` | `/v1/audit/verify` | Verify global debit/credit balance, account sums, and SHA-256 audit chain |
| `GET` | `/v1/risk-alerts` | Retrieve velocity, fan-in mule, and high-value alerts |
| `GET` | `/metrics` | Prometheus metrics (`payrail_transfers_total`, `payrail_http_duration_ms`, etc.) |

---

## Architecture Decision Records (ADRs)

1. **ADR-001 — Integer Sen Storage over Floating Point:** All amounts are validated as positive integers in Malaysian sen (`BIGINT` in PostgreSQL, `INTEGER` in SQLite) to avoid IEEE-754 rounding discrepancies across high-volume clearing batches.
2. **ADR-002 — Database Triggers for Append-Only Financial & Audit Rows:** Application discipline alone can be bypassed by ad-hoc scripts or bugs. Enforcing `BEFORE UPDATE` / `BEFORE DELETE` abort triggers in both SQLite and PostgreSQL guarantees immutability at the storage boundary.
3. **ADR-003 — Transactional Outbox over Dual-Write Publishing:** Publishing directly to a message broker inside a request handler creates split-brain drift if the DB rolls back or the broker times out. Storing `outbox_events` inside the ledger's `BEGIN IMMEDIATE` transaction guarantees at-least-once delivery without phantom events.
4. **ADR-004 — Zero-Dependency Core + PostgreSQL Production Mirror:** Using Node 24's built-in `node:sqlite` (WAL mode) and native TypeScript keeps tests deterministic, fast, and dependency-supply-chain clean, while [`sql/schema.postgres.sql`](./sql/schema.postgres.sql) provides the production PostgreSQL 16 schema with deterministic `ORDER BY id FOR UPDATE` locking guidance.

---

## Failure-Mode Analysis

| Failure Scenario | System Behavior & Mitigation |
|---|---|
| **Client times out & retries `POST /v1/transfers` 50 times concurrently** | `BEGIN IMMEDIATE` serializes write lock; first request settles, remaining 49 hit `idempotency_keys` and return `200 OK` (`idempotentReplay: true`) with identical `transferId` and zero duplicate debits. |
| **Client reuses `Idempotency-Key` with altered `amountSen`** | SHA-256 `request_hash` mismatch triggers `409 Conflict` without touching balances. |
| **50 concurrent distinct transfers race for limited account balance** | Atomic `BEGIN IMMEDIATE` balance checks ensure exact non-negative enforcement; funded requests settle (`201`), excess requests fail cleanly with `422 Insufficient Funds`, final balance >= `0`. |
| **DB commits transfer, webhook receiver is down** | Transfer remains `SETTLED`; outbox worker retries with exponential backoff and moves exhausted events to `DEAD_LETTER` for replay once downstream recovers. |
| **Attacker replays captured webhook after 5 minutes** | `verifyWebhookSignature` rejects timestamps older than `300s` (`timestamp_outside_replay_window`) and compares signatures via constant-time `timingSafeEqual`. |
| **External bank settlement file drifts from internal ledger** | `POST /v1/reconcile` flags exact `UETR` discrepancies (`AMOUNT_MISMATCH`, `MISSING_IN_LEDGER`, `MISSING_IN_SETTLEMENT`, `STATUS_MISMATCH`) and persists the `reconciliation_runs` audit report. |

---

## Alignment with Malaysian Payments Infrastructure (PayNet / BNM RMiT)

- **DuitNow / RPP:** Proxy lookup (`MOBILE`, `NRIC`, `BRN`), ISO 20022 `UETR` tracking, and 24/7 real-time settlement semantics.
- **National Fraud Portal (NFP):** Real-time velocity burst and multi-sender fan-in mule detection telemetry.
- **BNM RMiT Operational Resilience:** Tamper-evident hash-chained audit logs, PII masking in telemetry, `/readyz` invariant verification, and reproducible CI/Docker packaging.
