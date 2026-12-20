# Gateway observability (`src/gateway/observability`)

Purpose: per-tenant rate limits and token/cost budgets, a tamper-evident usage
ledger, and structured metrics for the local LLM gateway, all redacted and
fail-closed. These fill the gap left by the gateway v3 hardening pass
(`docs/gateway/ARCHITECTURE.md` capability matrix rows for per-tenant budgets,
usage/cost ledger, and observability).

Modules:

- `trace.ts` — monotonically unique request ids (`newRequestId`,
  `readRequestId`) propagated through `X-Request-Id`; ids are 32-hex lower-case
  strings from `crypto.randomBytes` (no timestamps, no secrets).
- `prices.ts` — model price table (USD per million input/output tokens) and
  `estimateUsdCost`. An unknown model returns the literal `"unknown"` sentinel,
  never `0`; callers must propagate that sentinel instead of treating a missing
  model as free.
- `budget.ts` — `TenantBudgetManager`: fixed-window request rate limit plus
  cumulative token and USD budgets per tenant, injectable clock, fail-closed
  handling of unconfigured tenants, `429` + `Retry-After` semantics, and
  `usage()` snapshots.
- `ledger.ts` — `UsageLedger`: one hash-chained record per completed request
  written through an injectable `UsageSink`. The default JSONL sink is bounded
  (max bytes/file) and rotatable (bounded rotated files), append-only, 0600.
- `metrics.ts` — `MetricsRegistry`: counters and histograms for requests,
  errors by class, latency, tokens and cost per tenant/model, with a redacted
  Prometheus text render.
- `instrumentation.ts` — bundles the above into a `GatewayInstrumentation` used
  by `server.ts`/`upstream-proxy.ts`, plus budget/ledger config parsing from
  the environment.

Invariants:

- Fail closed: a tenant with no configured limit is denied when budget
  enforcement is enabled (policy `unknownTenant: "deny"` is the default).
- Never guess a cost as zero: unknown models and unparseable usage are recorded
  as `"unknown"` in both the ledger and the cost budget, never attributed to a
  price or parked as free.
- Nothing secret reaches metrics: metric names are static and label values are
  tenant/provider/model/status/error-class only. Prompts, provider keys and
  request headers are never label values or metric sample text. Label values
  are additionally passed through `redactSecrets`.
- The ledger is hash-chained and append-only; a tampered or truncated file
  fails `verifyUsageLedger` instead of being silently repaired.
- Budget, ledger, and metrics operations are synchronous and re-entrancy-safe
  (no interleaved awaits), so a single-threaded Node process cannot observe a
  torn read-modify-write.

Test command:

```bash
npx vitest run src/gateway/observability --config vitest.config.ts
npx tsc --noEmit -p tsconfig.json
```