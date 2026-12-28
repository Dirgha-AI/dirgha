# Observability & cost

<!-- evidence: packages/control-plane/test/observability.test.ts -->

How the CLI accounts for tokens and spend, exports sessions, and decides
whether telemetry may leave the machine.

## `/cost` — this session

Reads the `usage` entries from the current session's JSONL log, attributes
each turn to the model that was active (`model_change` entries), prices it
through the price catalogue, and prints per-turn lines plus totals.

- Prices come from `src/intelligence/prices.ts`; the table is injectable
  (`PriceTable`) so tests and custom catalogues can supply their own.
- Money is accumulated as integer pico-USD (`1e-12 USD`) and converted to a
  number once at the display boundary. A long session therefore sums
  exactly: fixture totals match the provider's numbers ±0, with no
  floating-point drift from repeatedly adding rounded per-turn costs.
- Unknown models keep their token counts and report `$0.0000` rather than
  guessing a price.

## `/usage` — across sessions

Replays every saved session log (optionally capped: `/usage 10`), prices the
usage entries with the same accounting, and prints a combined total plus one
row per session. The JSONL session logs under `~/.dirgha/sessions/` are the
only source; nothing is read from the network.

## `/status` — runtime snapshot

Prints the current model, provider, session id, context-window fill
(`tokens / window`, as a percentage) and uptime. Context usage and the start
time come from the session log when one is attached; otherwise the process
start time is used. Missing numbers print `unknown`, never a fake `0%`.

## Export and reimport

`/export <format> [path]` and `dirgha export-session <id> [path]` support:

| Format | Contents | Reimport |
| --- | --- | --- |
| `jsonl` | Raw session entries, one per line | `dirgha import-session <file>` |
| `json` | `{ id, exportedAt, entries, messages }` | `dirgha import-session <file>` |
| `html` | Shareable, escaped, redacted transcript | — |
| `markdown` | Human-readable transcript (default for `/export`) | — |

JSONL is the archival format. With redaction off (`--no-redact`) the
round-trip is lossless: `importSessionJsonl(exportSessionJsonl(entries))`
returns the same records, including usage entries, titles, branches and
system events.

### Redaction

Exports redact by default. `redactSecrets` scrubs known credential shapes
(provider key prefixes, cloud key ids, bearer/basic credentials, JWTs, PEM
private keys, `key=value` pairs with secret-looking names) and
`redactValue` additionally drops values under secret-looking object keys.
Redaction is intentionally irreversible: a redacted export is not
byte-lossless for the values it removed. Use `--no-redact` only for a
private archive that stays on your machine.

## Telemetry boundary

Telemetry is opt-in and off by default (`dirgha telemetry enable` to turn it
on, `DIRGHA_TELEMETRY=0|false|off` to force it off). The decision and the
transport are separate:

- `telemetryGateOpen()` in `src/observability/telemetry.ts` is the only place
  the opt-in decision is made.
- `createTelemetryClient()` takes an **injected sender**. When the gate is
  closed the sender is never invoked, so there is zero network activity.
  Tests assert exactly that with a mock sender.
- The production sender in `src/telemetry/sender.ts` performs the HTTP
  request only after the gate opens; failures are swallowed so telemetry can
  never affect a command.

What is sent, and what never is, is documented in
`docs/privacy/CLI-TELEMETRY.md`.
