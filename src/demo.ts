import { initDatabase } from "./db.ts";
import { PayRailLedger } from "./ledger.ts";
import { reconcileSettlement } from "./reconciliation.ts";
import { dispatchPendingOutbox, verifyWebhookSignature } from "./webhook.ts";

async function runDemo(): Promise<void> {
  const db = initDatabase(":memory:");
  const ledger = new PayRailLedger(db);

  ledger.createAccount({ id: "acc_ali", ownerName: "Ali Bin Ahmad", bic: "MBBEMYKL", initialBalanceSen: 250_000 });
  ledger.createAccount({ id: "acc_kedai", ownerName: "Kedai Kopi Jaya", bic: "CIMBMYKL", initialBalanceSen: 10_000 });
  ledger.registerProxy({ proxyType: "MOBILE", proxyValue: "+60168684247", accountId: "acc_kedai" });

  const tx1 = ledger.postTransfer("demo-idem-001", {
    debtorAccountId: "acc_ali",
    creditorProxy: { proxyType: "MOBILE", proxyValue: "+60168684247" },
    amountSen: 15_000,
    currency: "MYR",
    remittanceInfo: "DuitNow QR Kopi & Nasi Lemak",
  });

  const replay = ledger.postTransfer("demo-idem-001", {
    debtorAccountId: "acc_ali",
    creditorProxy: { proxyType: "MOBILE", proxyValue: "+60168684247" },
    amountSen: 15_000,
    currency: "MYR",
    remittanceInfo: "DuitNow QR Kopi & Nasi Lemak",
  });

  const secret = "demo-hmac-secret";
  const dispatch = await dispatchPendingOutbox(
    db,
    async ({ payload, signature, timestampSec }) => {
      const check = verifyWebhookSignature(payload, signature, timestampSec, secret, timestampSec);
      return { ok: check.valid };
    },
    secret,
  );

  const recon = reconcileSettlement(db, [
    { uetr: tx1.uetr, amountSen: 15_000, currency: "MYR", status: "SETTLED" },
  ]);

  const invariants = ledger.verifyInvariants();

  console.log(
    JSON.stringify(
      {
        transfer: tx1,
        replayIdempotent: replay.idempotentReplay,
        webhookDispatch: dispatch,
        reconciliation: recon,
        invariants,
      },
      null,
      2,
    ),
  );
}

runDemo().catch((err) => {
  console.error(err);
  process.exit(1);
});
