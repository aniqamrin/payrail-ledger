/**
 * Lightweight Prometheus-compatible metrics collector (text/plain; version=0.0.4).
 */
export class MetricsRegistry {
  public transfersTotal = 0;
  public idempotencyReplaysTotal = 0;
  public reversalsTotal = 0;
  public riskAlertsTotal = 0;
  public httpRequestsTotal = 0;
  private durationsMs: number[] = [];

  public recordDuration(ms: number): void {
    this.durationsMs.push(ms);
    if (this.durationsMs.length > 5000) {
      this.durationsMs.shift();
    }
  }

  public percentile(p: number): number {
    if (this.durationsMs.length === 0) return 0;
    const sorted = [...this.durationsMs].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return Number(sorted[idx].toFixed(3));
  }

  public renderPrometheus(): string {
    const p50 = this.percentile(50);
    const p95 = this.percentile(95);
    const p99 = this.percentile(99);
    return [
      "# HELP payrail_transfers_total Total settled transfers",
      "# TYPE payrail_transfers_total counter",
      `payrail_transfers_total ${this.transfersTotal}`,
      "# HELP payrail_idempotency_replays_total Total idempotent transfer/reversal replays served",
      "# TYPE payrail_idempotency_replays_total counter",
      `payrail_idempotency_replays_total ${this.idempotencyReplaysTotal}`,
      "# HELP payrail_reversals_total Total compensating transfer reversals",
      "# TYPE payrail_reversals_total counter",
      `payrail_reversals_total ${this.reversalsTotal}`,
      "# HELP payrail_risk_alerts_total Total NFP-inspired risk alerts triggered",
      "# TYPE payrail_risk_alerts_total counter",
      `payrail_risk_alerts_total ${this.riskAlertsTotal}`,
      "# HELP payrail_http_requests_total Total HTTP requests handled",
      "# TYPE payrail_http_requests_total counter",
      `payrail_http_requests_total ${this.httpRequestsTotal}`,
      "# HELP payrail_http_duration_ms HTTP request latency summary in milliseconds",
      "# TYPE payrail_http_duration_ms summary",
      `payrail_http_duration_ms{quantile="0.5"} ${p50}`,
      `payrail_http_duration_ms{quantile="0.95"} ${p95}`,
      `payrail_http_duration_ms{quantile="0.99"} ${p99}`,
      `payrail_http_duration_ms_count ${this.durationsMs.length}`,
      "",
    ].join("\n");
  }
}
