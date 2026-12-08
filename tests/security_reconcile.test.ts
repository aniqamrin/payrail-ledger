import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initDatabase } from "../src/db.ts";
import { PayRailLedger } from "../src/ledger.ts";
import { maskPii } from "../src/pii.ts";
import { parseSettlementCsv, reconcileSettlement } from "../src/reconciliation.ts";
import { dispatchPendingOutbox, signWebhookPayload, verifyWebhookSignature } from "../src/webhook.ts";

describe("HMAC webhooks, outbox DLQ, reconciliation, NFP risk rules, and audit chain", () => {
  it("verifies HMAC-SHA256 webhook signatures and rejects tampered or stale replay payloads", () => {
    const secret = "payrail-webhook-secret";
    const payload = JSON.stringify({ transferId: "tx_123", amountSen: 1500 });
    const nowSec = 1_765_100_000;
    const sig = signWebhookPayload(payload, secret, nowSec);

    assert.deepEqual(verifyWebhookSignature(payload, sig, nowSec, secret, nowSec + 10), { valid: true });

    const tampered = verifyWebhookSignature(
      JSON.stringify({ transferId: "tx_123", amountSen: 9999 }),
      sig,
      nowSec,
      secret,
      nowSec + 10,
    );
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reason, "signature_mismatch");

    const stale = verifyWebhookSignature(payload, sig, nowSec, secret, nowSec + 301);
    assert.equal(stale.valid, false);
    assert.equal(stale.reason, "timestamp_outside_replay_window");
  });

  it("retries failed outbox deliveries and moves exhausted events to DEAD_LETTER", async () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);
    ledger.createAccount({ id: "acc_1", ownerName: "Payer", bic: "MBBEMYKL", initialBalanceSen: 20_000 });
    ledger.createAccount({ id: "acc_2", ownerName: "Payee", bic: "CIMBMYKL", initialBalanceSen: 0 });

    ledger.postTransfer("dlq-1", {
      debtorAccountId: "acc_1",
      creditorAccountId: "acc_2",
      amountSen: 5_000,
      currency: "MYR",
    });

    const failingDeliver = async () => ({ ok: false, error: "503 downstream timeout" });
    const t0 = new Date("2026-12-08T04:00:00.000Z");

    const r1 = await dispatchPendingOutbox(db, failingDeliver, "sec", 3, t0.toISOString());
    assert.equal(r1.retried, 1);

    const r2 = await dispatchPendingOutbox(db, failingDeliver, "sec", 3, new Date(t0.getTime() + 10_000).toISOString());
    assert.equal(r2.retried, 1);

    const r3 = await dispatchPendingOutbox(db, failingDeliver, "sec", 3, new Date(t0.getTime() + 30_000).toISOString());
    assert.equal(r3.deadLettered, 1);

    const row = db.prepare("SELECT status, attempts FROM outbox_events LIMIT 1").get() as {
      status: string;
      attempts: number;
    };
    assert.equal(row.status, "DEAD_LETTER");
    assert.equal(row.attempts, 3);
  });

  it("reconciles settlement CSV and surfaces MATCHED, AMOUNT_MISMATCH, MISSING_IN_LEDGER, and MISSING_IN_SETTLEMENT", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);

    ledger.createAccount({ id: "acc_r1", ownerName: "R1", bic: "MBBEMYKL", initialBalanceSen: 50_000 });
    ledger.createAccount({ id: "acc_r2", ownerName: "R2", bic: "CIMBMYKL", initialBalanceSen: 0 });

    const txMatched = ledger.postTransfer("rec-1", {
      uetr: "11111111-1111-4111-8111-111111111111",
      debtorAccountId: "acc_r1",
      creditorAccountId: "acc_r2",
      amountSen: 10_000,
      currency: "MYR",
    });

    const txMismatch = ledger.postTransfer("rec-2", {
      uetr: "22222222-2222-4222-8222-222222222222",
      debtorAccountId: "acc_r1",
      creditorAccountId: "acc_r2",
      amountSen: 12_000,
      currency: "MYR",
    });

    const txMissingInSettlement = ledger.postTransfer("rec-3", {
      uetr: "33333333-3333-4333-8333-333333333333",
      debtorAccountId: "acc_r1",
      creditorAccountId: "acc_r2",
      amountSen: 5_000,
      currency: "MYR",
    });

    const csv = [
      "uetr,amount_sen,currency,status",
      `${txMatched.uetr},10000,MYR,SETTLED`,
      `${txMismatch.uetr},11500,MYR,SETTLED`,
      `44444444-4444-4444-8444-444444444444,7000,MYR,SETTLED`,
    ].join("\n");

    const records = parseSettlementCsv(csv);
    const report = reconcileSettlement(db, records);

    assert.equal(report.matchedCount, 1);
    assert.equal(report.discrepancies.length, 3);
    assert.ok(report.discrepancies.some((d) => d.uetr === txMismatch.uetr && d.category === "AMOUNT_MISMATCH" && d.varianceSen === 500));
    assert.ok(report.discrepancies.some((d) => d.uetr === txMissingInSettlement.uetr && d.category === "MISSING_IN_SETTLEMENT"));
    assert.ok(report.discrepancies.some((d) => d.uetr === "44444444-4444-4444-8444-444444444444" && d.category === "MISSING_IN_LEDGER"));
  });

  it("triggers NFP-inspired velocity burst, fan-in mule, and high-value alerts + masks PII", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);

    ledger.createAccount({ id: "acc_s1", ownerName: "Sender One", bic: "MBBEMYKL", initialBalanceSen: 1_000_000 });
    ledger.createAccount({ id: "acc_s2", ownerName: "Sender Two", bic: "CIMBMYKL", initialBalanceSen: 100_000 });
    ledger.createAccount({ id: "acc_s3", ownerName: "Sender Three", bic: "RHBBMYKL", initialBalanceSen: 100_000 });
    ledger.createAccount({ id: "acc_mule", ownerName: "Suspect Mule", bic: "PBBEMYKL", initialBalanceSen: 0 });

    // Trigger velocity burst (>= 5 transfers from acc_s1) + high value (>= 500_000 sen)
    for (let i = 0; i < 5; i += 1) {
      ledger.postTransfer(`vel-${i}`, {
        debtorAccountId: "acc_s1",
        creditorAccountId: "acc_mule",
        amountSen: i === 0 ? 500_000 : 1_000,
        currency: "MYR",
      });
    }

    // Trigger fan-in mule (>= 3 distinct senders paying acc_mule)
    ledger.postTransfer("fan-2", {
      debtorAccountId: "acc_s2",
      creditorAccountId: "acc_mule",
      amountSen: 1_000,
      currency: "MYR",
    });
    ledger.postTransfer("fan-3", {
      debtorAccountId: "acc_s3",
      creditorAccountId: "acc_mule",
      amountSen: 1_000,
      currency: "MYR",
    });

    const alerts = ledger.listRiskAlerts();
    const codes = new Set(alerts.map((a) => a.ruleCode));
    assert.equal(codes.has("HIGH_VALUE_THRESHOLD"), true);
    assert.equal(codes.has("VELOCITY_BURST"), true);
    assert.equal(codes.has("FAN_IN_MULE"), true);

    assert.equal(maskPii("990101-10-1234"), "******-**-1234");
    assert.equal(maskPii("+60168684247").endsWith("4247"), true);
    assert.equal(maskPii("+60168684247").includes("6868"), false);
  });

  it("detects audit_log tampering when hash chain is broken", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);
    ledger.createAccount({ id: "acc_t1", ownerName: "T1", bic: "MBBEMYKL", initialBalanceSen: 10_000 });

    // Drop trigger in test-only simulation to verify verifyInvariants() catches storage tampering
    db.exec("DROP TRIGGER trg_audit_log_no_update;");
    db.prepare("UPDATE audit_log SET payload_json = '{\"tampered\":true}' WHERE seq = 1").run();

    const report = ledger.verifyInvariants();
    assert.equal(report.ok, false);
    assert.equal(report.auditChainValid, false);
    assert.equal(report.auditBrokenAtSeq, 1);
  });
});
