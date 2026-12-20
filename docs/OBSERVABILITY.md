# Observability: Budget Caps, Cost Ledger, Offline Spans & Audit Export

This document covers the local, offline observability surface added for
long-running agent runs:

- hard per-run budget caps (tokens, cost, tools, sandbox),
- a per-run/per-session cost ledger with reconciliation and export,
- minimal OpenTelemetry-compatible span export (file or console), and
- offline audit log export.

Everything here is local-first. There is **no network span exporter** and
span export is **off by default**.

## 1. Hard budget caps

Budget caps are enforced inside `runAgentLoop` (`src/kernel/agent-loop.ts`)
via `RunBudget` (`src/observability/budget.ts`). The loop checks caps:

- **before every provider request**,
- **immediately after provider usage is recorded**, and
- **before every tool call** (and after a sandboxed tool returns).

When any cap is reached the run stops at the cap. It does not issue another
provider request or tool call. The run then:

1. sets `stopReason: "budget"` and returns `budgetExceeded`
   (`{ kind, cap, limit, used, phase, message }`),
2. emits an `error` event with `reason: "budget"` and a named cap message,
3. appends a `system` / `budget_exceeded` progress marker to the session
   and snapshots the conversation (when a session is attached), and
4. emits an escalation entry to the audit log (`kind: "escalation"`,
   `reason: "budget_cap"`, `cap`, `limit`, `used`, `phase`, `runId`).

### Cap names and CLI flags

| Cap | Named reason | CLI flag | Env/API cap |
|---|---|---|---|
| Input + output tokens | `max_tokens` | `--max-tokens <n>` | `maxTokens` |
| Input tokens | `max_input_tokens` | — | `maxInputTokens` |
| Output tokens | `max_output_tokens` | — | `maxOutputTokens` |
| Estimated USD | `max_cost_usd` | `--max-cost-usd <n>` | `maxCostUsd` |
| Tool calls | `max_tool_calls` | `--max-tool-calls <n>` | `maxToolCalls` |
| Sandbox tool calls | `max_sandbox_calls` | `--max-sandbox-calls <n>` | `maxSandboxCalls` |
| Sandbox ms | `max_sandbox_ms` | `--max-sandbox-ms <n>` | `maxSandboxMs` |

Semantics:

- Omitted caps are unlimited.
- An explicit cap of `0` allows zero usage and trips before the first
  matching action.
- A cap trips when `used >= limit`.
- Sandbox tools default to `shell`, `host_exec`, and `browser`; callers can
  extend the set with `sandboxToolNames`.
- The one-shot CLI exits with code `75` on a budget stop and prints a
  resume hint (the session checkpoint is already persisted).

Cost caps use `costCalculator` when the caller supplies one (the CLI does),
otherwise the local price catalogue. Models without a price entry contribute
`$0` to the running budget; the ledger records them honestly as `unknown`
(see below).

## 2. Cost ledger

`src/observability/ledger.ts` records one entry per provider turn with:

- `runId`, `sessionId`, `provider`, `model`,
- `inputTokens`, `outputTokens`, `cachedTokens`,
- `costUsd` and `costStatus`:
  - `"estimated"` — priced from the local catalogue,
  - `"free"` — catalogue entry with zero rates (`costUsd: 0`),
  - `"unknown"` — no price entry (`costUsd: null`; never guessed).

Costs are accounted in whole micro-USD per entry, so totals are
order-independent and reconcile exactly at ±0 against fixtures.

The CLI writes the ledger to `~/.dirgha/cost/ledger.jsonl` (override with
`DIRGHA_COST_LEDGER_FILE`). Export a summary:

```bash
dirgha cost ledger                 # JSON summary
dirgha cost export --format=csv    # CSV summary
dirgha cost export --out ledger-summary.json
```

Programmatic API:

- `createCostLedger({ path?, now? })` — record entries (optional JSONL append)
- `readCostLedger(path)` — load JSONL entries
- `summarizeLedger(entries)` — totals, `byModel`, `bySession`, `costComplete`
- `reconcileLedger(entries, expected, tolerance = 0)` — delta per field; `ok`
  is true only when every delta is within tolerance (default exact ±0)
- `exportLedgerSummary(entries, "json" | "csv")`

## 3. OTel-compatible spans (offline)

`src/observability/tracer.ts` emits minimal spans whose field names follow
OTLP/JSON:

- `traceId` (32 hex), `spanId` (16 hex), optional `parentSpanId`,
- `name`, `kind` (`SPAN_KIND_INTERNAL|CLIENT|SERVER`),
- `startTimeUnixNano`, `endTimeUnixNano` (decimal strings),
- `attributes` (OTel KeyValue array with typed values),
- `status` (`STATUS_CODE_UNSET|OK|ERROR`),
- `resource.attributes` (`service.name`, `service.version`).

Spans emitted by the agent loop:

| Span | Parent | Key attributes |
|---|---|---|
| `dirgha.run` | — | `gen_ai.operation.name=invoke_agent`, `gen_ai.system`, `gen_ai.request.model`, `dirgha.session.id`, `dirgha.run.id`, token usage, `dirgha.stop_reason`, budget cap on kill |
| `dirgha.turn` | run | `dirgha.turn.index`, `dirgha.turn.id`, `gen_ai.request.model`, usage |
| `dirgha.provider.request` | turn | `gen_ai.operation.name=chat`, `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cached_tokens` |
| `dirgha.tool` | run | `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `dirgha.tool.call_id`, `dirgha.tool.sandbox`, `dirgha.tool.duration_ms`, `dirgha.tool.is_error` |

### Opt-in and exporters (no network)

Span export is **OFF by default**. Enable it explicitly:

```bash
# Local NDJSON file (default ~/.dirgha/traces/spans.jsonl)
DIRGHA_OBSERVABILITY=1 dirgha --otel "prompt"
# or
DIRGHA_OTEL_SPANS=1 DIRGHA_OTEL_SPANS_FILE=/tmp/spans.jsonl dirgha "prompt"

# Console (one JSON span per line on stdout)
DIRGHA_OBSERVABILITY=1 DIRGHA_OTEL_EXPORTER=console dirgha "prompt"
```

- `DIRGHA_OBSERVABILITY=1` or `DIRGHA_OTEL_SPANS=1` opts in (`true`/`on` also
  accepted).
- `DIRGHA_OTEL_EXPORTER=file|console` selects the offline exporter (file is
  the default). `--otel` is the CLI flag equivalent of opting in.
- `DIRGHA_TELEMETRY=0|false|off` is a hard kill switch that overrides span
  opt-in.
- The anonymous CLI telemetry sender (`dirgha telemetry`) remains separate
  and off by default; span export never sends anything over the network.

## 4. Audit export

The local audit log (`~/.dirgha/audit/events.jsonl`) can be exported
offline as NDJSON or a JSON array:

```bash
dirgha audit export                          # NDJSON to stdout
dirgha audit export --format=json            # JSON array to stdout
dirgha audit export --out /tmp/audit.ndjson  # write to file
dirgha audit export --since=2026-12-19T00:00:00Z --filter=escalation
```

Malformed lines are skipped. The export never mutates the log and never
uses the network. Programmatic API: `exportAuditLog(options)` and
`writeAuditExport(path, content)` in `src/audit/export.ts`.

## 5. Current limits

- Hard caps are enforced in the CLI agent loop. Control-plane relay/avatar
  budget checks and the interactive REPL flag wiring are separate surfaces
  and remain outside this slice.
- No OTLP/HTTP collector exporter is bundled; use the offline file/console
  exporters and ship the NDJSON to your own collector if needed.
- Span attributes deliberately exclude prompts, responses, tool arguments,
  and file contents.
