import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initDatabase } from "../src/db.ts";
import { ConflictError, InsufficientFundsError, PayRailLedger } from "../src/ledger.ts";

describe("PayRailLedger core invariants & DuitNow proxy routing", () => {
  it("enforces double-entry balance and DuitNow proxy routing", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);

    ledger.createAccount({ id: "acc_alice", ownerName: "Alice Tan", bic: "MBBEMYKL", initialBalanceSen: 100_000 });
    ledger.createAccount({ id: "acc_bob", ownerName: "Bob Lim", bic: "CIMBMYKL", initialBalanceSen: 25_000 });
    ledger.registerProxy({ proxyType: "MOBILE", proxyValue: "+60123456789", accountId: "acc_bob" });

    const tx = ledger.postTransfer("idem-proxy-1", {
      debtorAccountId: "acc_alice",
      creditorProxy: { proxyType: "MOBILE", proxyValue: "+60123456789" },
      amountSen: 30_000,
      currency: "MYR",
      remittanceInfo: "Lunch split",
    });

    assert.equal(tx.status, "SETTLED");
    assert.equal(tx.creditorAccountId, "acc_bob");
    assert.equal(tx.debtorBalanceSen, 70_000);
    assert.equal(tx.creditorBalanceSen, 55_000);
    assert.equal(tx.idempotentReplay, false);

    const invariants = ledger.verifyInvariants();
    assert.equal(invariants.ok, true);
    assert.equal(invariants.totalDebitsSen, invariants.totalCreditsSen);
    assert.equal(invariants.accountDrifts.length, 0);
    assert.equal(invariants.unbalancedJournals.length, 0);
    assert.equal(invariants.auditChainValid, true);
  });

  it("enforces DB-level append-only immutability on ledger_entries and audit_log", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);
    ledger.createAccount({ id: "acc_a", ownerName: "A", bic: "MBBEMYKL", initialBalanceSen: 50_000 });

    assert.throws(() => {
      db.prepare("UPDATE ledger_entries SET amount_sen = 999999").run();
    }, /immutable table/i);

    assert.throws(() => {
      db.prepare("DELETE FROM ledger_entries").run();
    }, /immutable table/i);

    assert.throws(() => {
      db.prepare("UPDATE audit_log SET event_type = 'TAMPERED'").run();
    }, /immutable table/i);

    assert.throws(() => {
      db.prepare("DELETE FROM audit_log").run();
    }, /immutable table/i);
  });

  it("handles compensating reversals without mutating original entries and blocks double reversal", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);

    ledger.createAccount({ id: "acc_sender", ownerName: "Sender", bic: "MBBEMYKL", initialBalanceSen: 80_000 });
    ledger.createAccount({ id: "acc_recv", ownerName: "Receiver", bic: "RHBBMYKL", initialBalanceSen: 0 });

    const tx = ledger.postTransfer("tx-rev-1", {
      debtorAccountId: "acc_sender",
      creditorAccountId: "acc_recv",
      amountSen: 20_000,
      currency: "MYR",
    });

    const rev = ledger.reverseTransfer("rev-idem-1", tx.transferId, "Duplicate merchant invoice");
    assert.equal(rev.status, "REVERSED");
    assert.equal(rev.amountSen, 20_000);
    assert.equal(ledger.getAccount("acc_sender").balanceSen, 80_000);
    assert.equal(ledger.getAccount("acc_recv").balanceSen, 0);

    // Idempotent replay of reversal returns cached response
    const revReplay = ledger.reverseTransfer("rev-idem-1", tx.transferId, "Duplicate merchant invoice");
    assert.equal(revReplay.idempotentReplay, true);
    assert.equal(revReplay.reversalId, rev.reversalId);

    // Distinct idempotency key cannot reverse the same transfer twice
    assert.throws(() => {
      ledger.reverseTransfer("rev-idem-2", tx.transferId, "Second reversal attempt");
    }, ConflictError);

    assert.equal(ledger.verifyInvariants().ok, true);
  });

  it("rejects overdraft transfers cleanly without side effects", () => {
    const db = initDatabase(":memory:");
    const ledger = new PayRailLedger(db);

    ledger.createAccount({ id: "acc_low", ownerName: "Low Bal", bic: "MBBEMYKL", initialBalanceSen: 1_000 });
    ledger.createAccount({ id: "acc_dest", ownerName: "Dest", bic: "CIMBMYKL", initialBalanceSen: 0 });

    assert.throws(() => {
      ledger.postTransfer("overdraft-1", {
        debtorAccountId: "acc_low",
        creditorAccountId: "acc_dest",
        amountSen: 5_000,
        currency: "MYR",
      });
    }, InsufficientFundsError);

    assert.equal(ledger.getAccount("acc_low").balanceSen, 1_000);
    assert.equal(ledger.getAccount("acc_dest").balanceSen, 0);
    assert.equal(ledger.verifyInvariants().ok, true);
  });
});
