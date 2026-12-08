/**
 * PII redaction & structured logging helpers aligned with financial telemetry hygiene.
 */

export function maskPii(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  // Malaysian NRIC format: 6 digits - 2 digits - 4 digits (or 12 digits)
  if (/^\d{6}-?\d{2}-?\d{4}$/.test(trimmed)) {
    const digits = trimmed.replace(/-/g, "");
    return `******-**-${digits.slice(-4)}`;
  }

  // Mobile number (+60... or 01...)
  if (/^(\+?60|0)1\d{7,9}$/.test(trimmed)) {
    return `${"*".repeat(Math.max(trimmed.length - 4, 4))}${trimmed.slice(-4)}`;
  }

  if (trimmed.length <= 4) {
    return "****";
  }

  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

export function sanitizeObjectForAudit(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (
      typeof val === "string" &&
      (lower.includes("nric") ||
        lower.includes("mobile") ||
        lower.includes("phone") ||
        lower.includes("proxyvalue") ||
        lower.includes("ownername"))
    ) {
      out[key] = maskPii(val);
    } else if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      out[key] = sanitizeObjectForAudit(val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function logStructured(
  level: "INFO" | "WARN" | "ERROR",
  event: string,
  correlationId: string,
  meta: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    correlationId,
    ...sanitizeObjectForAudit(meta),
  });
  if (level === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
}
