# Operator SLO, quota and spend snapshot

## Endpoint

`GET /api/v1/observability/slo?workspaceId=<workspace-id>`

The request requires a valid session cookie or API token and at least the
`viewer` role in that workspace. API tokens are bound to their workspace. The
response is scoped to the authenticated caller where noted below.

Without `workspaceId`, the same path retains its public aggregate response:
SLO definitions, evaluations, alert records and the process metrics snapshot.
That aggregate contains no workspace quota or billing data.

## Response

```json
{
  "windowSeconds": null,
  "requests": 1000,
  "errorRate": 0.001,
  "p50LatencyMs": 1000,
  "p95LatencyMs": 1000,
  "availability": 0.999,
  "quota": {
    "used": 0,
    "limit": 10,
    "remaining": 10,
    "paid": false,
    "plan": "community"
  },
  "spend": {
    "currency": "USD",
    "amount": 149,
    "period": {
      "start": "2026-12-01T00:00:00.000Z",
      "end": "2027-01-01T00:00:00.000Z"
    }
  },
  "targets": {
    "availability": 0.999,
    "latencyP95Ms": 1000,
    "errorRate": 0.01
  },
  "status": "healthy",
  "reasons": [
    {
      "code": "metrics_process_scope",
      "message": "HTTP metrics are process-wide, not scoped to this workspace."
    },
    {
      "code": "window_unknown",
      "message": "The metrics registry does not retain a start timestamp; counts are process-lifetime and latency is a retained window."
    }
  ]
}
```

The example values above illustrate the shape; they are not live measurements.

`null` means unknown. It is never substituted with zero. A zero spend is
returned only when paid order history exists and proves that no paid order was
created in the requested month. `reasons` contains bounded codes explaining
unknowns, breaches and scope limitations.

## Definitions and targets

The targets are derived from `src/observability/slo.ts` and the operator-editable
`src/observability/slo.json`; they are not a second policy source.

| Measure | Definition | Target | Early warning |
|---|---|---:|---:|
| Availability | Non-5xx HTTP responses divided by all observed HTTP responses | `>= 0.999` | `< 0.9995` |
| p95 latency | Nearest-rank 95th percentile of retained HTTP request durations | `<= 1000 ms` | `> 500 ms` |
| Error rate | 5xx HTTP responses divided by all observed HTTP responses | `<= 0.01` | `> 0.005` |

Target boundaries are inclusive. p50 is informational and does not affect the
snapshot status.

`status` is evaluated as follows:

- `degraded`: at least one known measurement breaches its target. A known
  breach takes precedence over other missing measurements.
- `unknown`: no breach is known, but a required measurement is missing or
  invalid.
- `healthy`: requests, availability, error rate and p95 latency are present and
  within target.

Quota and spend are operator context, not service-health targets. An exhausted
free quota adds a `quota_exhausted` reason but does not mark a healthy service as
degraded. Quota enforcement remains the chat route's existing HTTP 402 refusal.

## Measurement scope

- HTTP request counts, error rate and availability are **process-wide**. The
  registry does not label series by workspace. The authenticated route gates
  access to the snapshot, but it does not turn these metrics into per-tenant
  metrics.
- Request counters cover process lifetime. Latency quantiles cover only the
  bounded retained observation window, not process lifetime.
- The registry does not retain a first-observation timestamp, so
  `windowSeconds` is `null` with a `window_unknown` reason. Do not infer a
  fixed five-minute or hourly window.
- p50 and p95 are nearest-rank quantiles over retained observations. Old
  observations are dropped when the bounded histogram fills.
- Quota is the **caller's** persisted hosted-message quota, not a workspace-wide
  counter. Paid workspaces are exempt from the free hosted-message cap.
- Spend is the sum of `paid` billing orders whose `created_at` falls in the UTC
  calendar month, reported in major currency units. Pending and failed orders
  are excluded. The period is half-open: `start` is inclusive and `end` is
  exclusive.
- The billing-order read is capped at 500 rows. At that cap, spend is unknown
  because older orders cannot be ruled out.
- Orders with multiple currencies in the month produce unknown spend rather
  than an invalid mixed-currency total.
- Spend is attributed by order creation time, not provider settlement or
  payment-confirmation time. It is not accrued usage, tax, refund-adjusted
  revenue or a provider invoice total.

## Dashboards and alerts

No prebuilt dashboard is created by this endpoint. Operators can use the
existing surfaces without inventing measurements:

- `GET /metrics` and `GET /api/v1/metrics` expose Prometheus text, including
  `dirgha_http_requests_total`, `dirgha_http_errors_total` and
  `dirgha_http_request_duration_seconds`.
- `GET /api/v1/observability/slo` without `workspaceId` returns aggregate SLO
  evaluations and alert records.
- `GET /api/v1/observability/alerts` returns the same service and billing alert
  state without the full metrics snapshot.
- The authenticated workspace snapshot is suitable for an operator console or
  an external poller. Alert on `status`, reason codes, quota remaining and
  unknown spend according to the deployment's runbook.

The existing alert state machine maps a target breach to `breach`, missing data
to `warn`, and an in-target value past its early-warning edge to `warn`.

## What is not measured

This snapshot does not measure:

- workspace-isolated request volume, errors or latency;
- provider response time, model time-to-first-token, tool execution time or
  queue wait;
- external synthetic availability or client-side failures;
- a fixed time-based SLO window;
- audit continuity or receipt-verification health (those remain separate
  aggregate SLOs);
- real-time provider spend, accrued metering, refunds, taxes or invoices;
- quota consumption by other users in the workspace.

Do not present this response as a tenant SLA report or a complete billing
ledger.

## Operator response

1. **`healthy`**: continue normal monitoring. Check that quota remaining is
   sufficient for the caller's expected work.
2. **`unknown`**: read `reasons`. For missing HTTP measurements, confirm the
   process has served traffic and that `/metrics` is being scraped. For unknown
   spend, inspect billing orders and provider records; do not replace `null`
   with zero.
3. **`degraded`**: compare the breached measure with `/metrics`, recent deploys
   and the affected route patterns. Use trace and audit evidence for the
   failing requests. Do not assume the breach is isolated to the workspace;
   the HTTP metrics are process-wide.
4. **`quota_exhausted`**: tell the caller to upgrade the workspace, connect
   their own API key or local model, or self-host. The chat route continues to
   return HTTP 402 with `free_limit_reached`; this is expected enforcement, not
   an outage.
5. **Unknown or mixed-currency spend**: reconcile the workspace's billing orders
   with the provider. Keep the amount unknown until the data supports one
   currency and a complete period total.
