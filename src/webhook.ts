import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OutboxEvent } from "./types.ts";

export function signWebhookPayload(payload: string, secret: string, timestampSec: number): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${payload}`, "utf8").digest("hex");
}

export function verifyWebhookSignature(
  payload: string,
  signatureHex: string,
  timestampSec: number,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  maxAgeSec = 300,
): { valid: boolean; reason?: string } {
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > maxAgeSec) {
    return { valid: false, reason: "timestamp_outside_replay_window" };
  }

  const expectedHex = signWebhookPayload(payload, secret, timestampSec);
  const actualBuf = Buffer.from(signatureHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: "signature_mismatch" };
  }

  if (!timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: "signature_mismatch" };
  }

  return { valid: true };
}

export type WebhookDeliverFn = (input: {
  eventId: string;
  eventType: string;
  payload: string;
  signature: string;
  timestampSec: number;
}) => Promise<{ ok: boolean; error?: string }>;

export interface DispatchSummary {
  processed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

export async function dispatchPendingOutbox(
  db: DatabaseSync,
  deliverFn: WebhookDeliverFn,
  secret: string,
  maxAttempts = 3,
  nowIso: string = new Date().toISOString(),
): Promise<DispatchSummary> {
  const rows = db
    .prepare(
      `SELECT id, aggregate_id, event_type, payload_json, status, attempts, next_retry_at, last_error, created_at, delivered_at
       FROM outbox_events
       WHERE status IN ('PENDING', 'RETRY')
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
       ORDER BY created_at ASC`,
    )
    .all(nowIso) as Array<{
    id: string;
    aggregate_id: string;
    event_type: string;
    payload_json: string;
    status: OutboxEvent["status"];
    attempts: number;
    next_retry_at: string | null;
    last_error: string | null;
    created_at: string;
    delivered_at: string | null;
  }>;

  const summary: DispatchSummary = {
    processed: rows.length,
    delivered: 0,
    retried: 0,
    deadLettered: 0,
  };

  for (const row of rows) {
    const timestampSec = Math.floor(Date.parse(nowIso) / 1000);
    const signature = signWebhookPayload(row.payload_json, secret, timestampSec);
    const nextAttempts = row.attempts + 1;

    let result: { ok: boolean; error?: string };
    try {
      result = await deliverFn({
        eventId: row.id,
        eventType: row.event_type,
        payload: row.payload_json,
        signature,
        timestampSec,
      });
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (result.ok) {
      db.prepare(
        `UPDATE outbox_events
         SET status = 'DELIVERED', attempts = ?, delivered_at = ?, last_error = NULL
         WHERE id = ?`,
      ).run(nextAttempts, nowIso, row.id);
      summary.delivered += 1;
    } else if (nextAttempts >= maxAttempts) {
      db.prepare(
        `UPDATE outbox_events
         SET status = 'DEAD_LETTER', attempts = ?, last_error = ?
         WHERE id = ?`,
      ).run(nextAttempts, result.error ?? "max_attempts_exceeded", row.id);
      summary.deadLettered += 1;
    } else {
      const backoffMs = Math.pow(2, nextAttempts) * 1000;
      const retryAt = new Date(Date.parse(nowIso) + backoffMs).toISOString();
      db.prepare(
        `UPDATE outbox_events
         SET status = 'RETRY', attempts = ?, next_retry_at = ?, last_error = ?
         WHERE id = ?`,
      ).run(nextAttempts, retryAt, result.error ?? "delivery_failed", row.id);
      summary.retried += 1;
    }
  }

  return summary;
}
