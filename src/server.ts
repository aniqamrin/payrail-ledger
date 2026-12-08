import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AppError, PayRailLedger, ValidationError } from "./ledger.ts";
import { logStructured } from "./pii.ts";
import { parseSettlementCsv, reconcileSettlement } from "./reconciliation.ts";
import type { CreateAccountInput, RegisterProxyInput, SettlementRecord, TransferRequest } from "./types.ts";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, correlationId: string): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Correlation-Id": correlationId,
  });
  res.end(payload);
}

function sendText(res: ServerResponse, statusCode: number, contentType: string, body: string): void {
  res.writeHead(statusCode, { "Content-Type": contentType });
  res.end(body);
}

export function createPayRailServer(ledger: PayRailLedger): Server {
  return createServer(async (req, res) => {
    const startNs = process.hrtime.bigint();
    const correlationId = (req.headers["x-correlation-id"] as string | undefined) || randomUUID();
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    ledger.metrics.httpRequestsTotal += 1;

    try {
      if (method === "GET" && path === "/healthz") {
        sendJson(res, 200, { status: "ok", service: "payrail-ledger" }, correlationId);
        return;
      }

      if (method === "GET" && path === "/readyz") {
        const invariants = ledger.verifyInvariants();
        sendJson(res, invariants.ok ? 200 : 503, { ready: invariants.ok, invariants }, correlationId);
        return;
      }

      if (method === "GET" && path === "/metrics") {
        sendText(res, 200, "text/plain; version=0.0.4; charset=utf-8", ledger.metrics.renderPrometheus());
        return;
      }

      if (method === "GET" && path === "/v1/audit/verify") {
        const report = ledger.verifyInvariants();
        sendJson(res, report.ok ? 200 : 500, report, correlationId);
        return;
      }

      if (method === "GET" && path === "/v1/risk-alerts") {
        sendJson(res, 200, { alerts: ledger.listRiskAlerts() }, correlationId);
        return;
      }

      if (method === "POST" && path === "/v1/accounts") {
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as CreateAccountInput;
        const account = ledger.createAccount(body);
        sendJson(res, 201, account, correlationId);
        return;
      }

      const accountMatch = path.match(/^\/v1\/accounts\/([^/]+)$/);
      if (method === "GET" && accountMatch) {
        const account = ledger.getAccount(decodeURIComponent(accountMatch[1]));
        sendJson(res, 200, account, correlationId);
        return;
      }

      if (method === "POST" && path === "/v1/proxies") {
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as RegisterProxyInput;
        const proxy = ledger.registerProxy(body);
        sendJson(res, 201, proxy, correlationId);
        return;
      }

      if (method === "POST" && path === "/v1/transfers") {
        const idemKey = (req.headers["idempotency-key"] as string | undefined) ?? "";
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as TransferRequest;
        const result = ledger.postTransfer(idemKey, body);
        sendJson(res, result.idempotentReplay ? 200 : 201, result, correlationId);
        return;
      }

      const reverseMatch = path.match(/^\/v1\/transfers\/([^/]+)\/reverse$/);
      if (method === "POST" && reverseMatch) {
        const idemKey = (req.headers["idempotency-key"] as string | undefined) ?? "";
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as { reason?: string };
        const result = ledger.reverseTransfer(
          idemKey,
          decodeURIComponent(reverseMatch[1]),
          body.reason ?? "",
        );
        sendJson(res, result.idempotentReplay ? 200 : 201, result, correlationId);
        return;
      }

      if (method === "POST" && path === "/v1/reconcile") {
        const contentType = (req.headers["content-type"] ?? "").toLowerCase();
        const raw = await readBody(req);
        let records: SettlementRecord[];
        if (contentType.includes("text/csv")) {
          records = parseSettlementCsv(raw);
        } else {
          const parsed = JSON.parse(raw || "{}") as { records?: SettlementRecord[] } | SettlementRecord[];
          records = Array.isArray(parsed) ? parsed : (parsed.records ?? []);
        }
        const report = reconcileSettlement(ledger.db, records);
        sendJson(res, 200, report, correlationId);
        return;
      }

      sendJson(res, 404, { error: "ROUTE_NOT_FOUND", path }, correlationId);
    } catch (err) {
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "INVALID_JSON", message: err.message }, correlationId);
      } else if (err instanceof AppError) {
        sendJson(res, err.statusCode, { error: err.code, message: err.message }, correlationId);
      } else if (err instanceof ValidationError) {
        sendJson(res, 400, { error: err.code, message: err.message }, correlationId);
      } else {
        logStructured("ERROR", "unhandled_http_error", correlationId, {
          message: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 500, { error: "INTERNAL_ERROR", message: "Internal server error" }, correlationId);
      }
    } finally {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      ledger.metrics.recordDuration(elapsedMs);
    }
  });
}
