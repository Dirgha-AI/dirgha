# SLO measurement from receipts

<!-- evidence: scripts/__tests__/slo-from-receipts.test.mjs -->

This page defines the availability and latency service-level objectives that
can be measured from recorded `dirgha.receipt/v1` envelopes and the harness
that measures them. The numbers are computed from receipts on disk, not typed
by hand.

## Definitions

| Term | Definition |
| --- | --- |
| Observation | One in-window `dirgha.receipt/v1` envelope whose payload carries a service outcome (see the contract below) |
| Availability SLI | Successful observations divided by all observations for the service in the measurement window |
| Latency SLI | Nearest-rank p95 of `latency_ms` over the observations that carry a latency, in the same window |
| Measurement window | Trailing window ending at the evaluation instant; default 30 days (`--window-days`) |
| Coverage | Distinct UTC days with at least one observation divided by the window days; below 80% the service is `unknown` (`insufficient_coverage`) rather than reported as healthy |
| Error budget | `1 - availability target` (0.001 for the 0.999 target), expressed as the percentage of that budget still remaining |
| Targets | Availability `>= 0.999`, p95 latency `<= 1000 ms` — the same defaults as `src/observability/slo.json` and `ops/synthetic-checks.json`; override with `--availability-target` and `--latency-p95-ms` |

Boundaries are inclusive: availability equal to the target and p95 equal to the
latency target meet the objective.

## Receipt contract

A receipt counts as an observation when all of the following hold:

- the envelope carries all nine canonical fields (`schema`, `kind`, `key_id`,
  `algorithm`, `payload`, `payload_sha256`, `issued_at`, `nonce`, `signature`)
  with `schema` equal to `dirgha.receipt/v1`, `algorithm` equal to `Ed25519`,
  a 64-hex `payload_sha256`, non-empty `kind`, `key_id`, `nonce` and
  `signature`, and a JSON object `payload`;
- `issued_at` is a strict ISO-8601 timestamp and falls inside the measurement
  window;
- the payload carries an outcome:
  - `ok` (boolean), else
  - `success` (boolean), else
  - `outcome` (`ok` / `success` / `succeeded` / `pass` / `passed`, or
    `error` / `failure` / `failed` / `timeout` / `fail`), else
  - `status` (number: 5xx is a failure, any other 1xx–5xx code is available,
    matching the request-based definition in [SLO.md](SLO.md)).
- `latency_ms` (or `duration_ms`) is an optional non-negative number. A receipt
  without a latency still counts for availability; it adds no latency sample.
- `service` (string) groups observations; when absent the service id is
  `dirgha`.

Anything else — malformed JSON, a non-canonical envelope, an unparseable
`issued_at`, a missing outcome or an out-of-window receipt — is skipped and
counted in the report's `skipped` map. It is never guessed at or imputed.

## Run the harness

```bash
node scripts/slo-from-receipts.mjs \
  --receipts .dirgha/receipts \
  --out slo-report.json \
  --status-out status-input.json
node scripts/status-page.mjs --input status-input.json --out status-site
```

- `--receipts` accepts a file (JSONL, NDJSON or a JSON array) or a directory of
  receipts; repeat the flag to combine sources.
- `--out` writes the `dirgha.slo-receipts/v1` report (per-service samples,
  availability, p50/p95/p99 latency, error-budget remaining, burn rate, state).
- `--status-out` writes a `dirgha.status-page/v1` input that
  `scripts/status-page.mjs` renders as the status dashboard
  ([STATUS-PAGE.md](STATUS-PAGE.md)).
- Exit code `0` means every measured service is healthy; `1` means a target
  was breached, a service is unknown, or no in-window observations were
  found; `2` is a usage or input error.

## Honesty rules

- No in-window observations is `unknown`, never availability 1.0 and never
  zero latency.
- Coverage is the share of UTC days in the window with at least one
  observation. Below 80% coverage the service state is `unknown`
  (`insufficient_coverage`), so a single sample cannot report healthy.
- A missing latency sample leaves p95 `null`; the service state is `unknown`
  until both an availability and a latency observation exist.
- A service below the availability target or above the p95 latency target is
  `degraded`, and the report names the reason
  (`availability_below_target` / `p95_above_target`).
- Coverage below 80% of the window is labelled as insufficient data by the
  status page instead of being shown as an uptime percentage.
- Signing and Ed25519 verification of the envelopes are checked by
  `dirgha verify receipt`; the harness validates the canonical envelope shape
  and the observation fields so it can run offline with the Node standard
  library only.

## Tests

`scripts/__tests__/slo-from-receipts.test.mjs` seeds receipts for the
availability, p95, error-budget, missing-data, malformed-input and CLI cases,
and feeds the generated status input through `scripts/status-page.mjs`. Run it
with `node --test scripts/__tests__/slo-from-receipts.test.mjs`; it is part of
`npm run test:ops`.
