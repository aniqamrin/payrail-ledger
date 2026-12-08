import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { initDatabase } from "../src/db.ts";
import { PayRailLedger } from "../src/ledger.ts";
import { createPayRailServer } from "../src/server.ts";
import type { TransferResponse } from "../src/types.ts";

describe("HTTP API concurrency, idempotency, and race-condition guarantees", () => {
  const db = initDatabase(":memory:");
  const ledger = new PayRailLedger(db);
  const server = createPayRailServer(ledger);
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    ledger.createAccount({ id: "acc_concurrent_src", ownerName: "Concurrent Payer", bic: "MBBEMYKL", initialBalanceSen: 100_000 });
    ledger.createAccount({ id: "acc_concurrent_dst", ownerName: "Concurrent Payee", bic: "CIMBMYKL", initialBalanceSen: 0 });
    ledger.createAccount({ id: "acc_limited_src", ownerName: "Limited Funds", bic: "HLBBMYKL", initialBalanceSen: 5_000 });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("handles 50 concurrent duplicate POST /v1/transfers with identical Idempotency-Key and zero double-spends", async () => {
    const payload = JSON.stringify({
      debtorAccountId: "acc_concurrent_src",
      creditorAccountId: "acc_concurrent_dst",
      amountSen: 10_000,
      currency: "MYR",
      remittanceInfo: "Concurrent retry storm",
    });

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        fetch(`${baseUrl}/v1/transfers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "burst-50-same-key",
          },
          body: payload,
        }),
      ),
    );

    const bodies = (await Promise.all(responses.map((r) => r.json()))) as TransferResponse[];
    const statuses = responses.map((r) => r.status);

    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 200).length, 49);

    const uniqueTransferIds = new Set(bodies.map((b) => b.transferId));
    assert.equal(uniqueTransferIds.size, 1);

    assert.equal(ledger.getAccount("acc_concurrent_src").balanceSen, 90_000);
    assert.equal(ledger.getAccount("acc_concurrent_dst").balanceSen, 10_000);
    assert.equal(ledger.verifyInvariants().ok, true);
  });

  it("allows exactly 5 of 50 concurrent distinct transfers when funds cover only 5", async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        fetch(`${baseUrl}/v1/transfers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `race-distinct-${idx}`,
          },
          body: JSON.stringify({
            debtorAccountId: "acc_limited_src",
            creditorAccountId: "acc_concurrent_dst",
            amountSen: 1_000,
            currency: "MYR",
          }),
        }),
      ),
    );

    const statuses = responses.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 5);
    assert.equal(statuses.filter((s) => s === 422).length, 45);
    assert.equal(ledger.getAccount("acc_limited_src").balanceSen, 0);
    assert.equal(ledger.getAccount("acc_concurrent_dst").balanceSen, 15_000);
    assert.equal(ledger.verifyInvariants().ok, true);
  });

  it("returns 409 Conflict when reusing an Idempotency-Key with a different amount", async () => {
    const res = await fetch(`${baseUrl}/v1/transfers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "burst-50-same-key",
      },
      body: JSON.stringify({
        debtorAccountId: "acc_concurrent_src",
        creditorAccountId: "acc_concurrent_dst",
        amountSen: 99_999,
        currency: "MYR",
        remittanceInfo: "Tampered retry",
      }),
    });

    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "CONFLICT");
  });
});
