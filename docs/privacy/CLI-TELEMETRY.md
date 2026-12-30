# Dirgha CLI — Telemetry Privacy

**Effective date**: 2026-04-28
**Inventory verified against the senders**: 2026-12-27
**Behaviour change (2026-12-27)**: audit sync is now opt-in and off by default, recorded per gateway, and controlled by the telemetry toggle.
**Audience**: any user of `@dirgha/code`
**Scope**: everything the CLI sends on its own behalf — anonymous usage telemetry, crash reports, audit sync to the Dirgha gateway, and the update check. Model calls and integrations you configure are covered by [DATA-FLOW](../security/DATA-FLOW.md).

## TL;DR

- **Usage telemetry is OFF by default.** Nothing is sent until you explicitly opt in.
- **The usage ping never carries**: prompts, model responses, file contents, API keys, OS usernames, or file paths.
- **We may send (only if enabled)**: CLI version, OS family (linux/macos/win), Node major version, command name.
- **Crash reports are a separate prompt** that fires only when `dirgha doctor --send-crash-report` is run by you.
- **Audit sync is OFF by default too.** Nothing is sent to a gateway on login. It runs only after you opt in with `dirgha telemetry enable`, which records the opt-in for the current gateway (`DIRGHA_GATEWAY_URL`, default `https://api.dirgha.ai`) under `telemetry.auditSync.gateways` in `~/.dirgha/config.json`. While you are logged in and opted in, the CLI pushes each agent turn's audit records to that gateway so the web dashboard can show them. `dirgha telemetry disable`, `DIRGHA_TELEMETRY=0` or `dirgha logout` stops it.
- You can disable telemetry (usage ping and audit sync) at any time with `dirgha telemetry disable`, or force it off for a process with `DIRGHA_TELEMETRY=0` (also accepts `false` or `off`, case-insensitive).

## Every outbound flow, in one table

| Flow | Default | What triggers it | Destination | Carries | Stop it with |
|---|---|---|---|---|---|
| Usage telemetry | **off** | explicit opt-in, then once per command | `https://t.dirgha.ai/v1/cli` | the five-field envelope below | `dirgha telemetry disable`, `DIRGHA_TELEMETRY=0` |
| Crash report | **off** | `dirgha doctor --send-crash-report`, answered yes | the configured telemetry endpoint (default `t.dirgha.ai`) | the crash bundle below | do not run it, or answer no |
| Audit sync | **off** | explicit opt-in (`dirgha telemetry enable`, recorded per gateway) + logged in, then end of every agent turn | `https://api.dirgha.ai` (override `DIRGHA_GATEWAY_URL`) | this machine's audit records for the turn | `dirgha telemetry disable`, `DIRGHA_TELEMETRY=0`, `dirgha logout` |
| Update check | on | at most once per 6 hours | `https://registry.npmjs.org` | a version lookup, no identifiers | `DIRGHA_NO_UPDATE_CHECK=1` |
| Span export | **off** | `DIRGHA_OBSERVABILITY=1` or `DIRGHA_OTEL_SPANS=1` | a local file or stdout — never a network | local spans; see [OBSERVABILITY](../OBSERVABILITY.md) | unset the variable |

## Usage telemetry (opt-in)

### What we send (when enabled) — the *minimum* possible

Each ping is a single HTTP POST to `https://t.dirgha.ai/v1/cli` (the default endpoint; override it with `dirgha telemetry endpoint <url>`). The sender is [src/telemetry/sender.ts](../../src/telemetry/sender.ts) and this table is checked against it. The JSON body contains exactly these top-level fields and no others:

| Field | Example | Why we need it |
|---|---|---|
| `api_key` | public project capture key (write-only) | Public capture key for the project (`phc_...` prefix, write-only). It allows event capture only, not data read, and is not a secret or user data. |
| `event` | `"cli_command"` | Tells us what kind of ping this is; unknown event kinds are dropped before any request. |
| `distinct_id` | hash of session id (16 hex) | Counts unique users. |
| `properties.version` | `"1.7.12"` | To detect when a release regresses |
| `properties.command` | `"ask"`, `"doctor"`, `"telemetry"` | To know which features are used |
| `properties.os` | `"linux"`, `"macos"`, `"win"`, or `"other"` | OS-specific bug triage. Coarse — never a kernel version. |
| `properties.node` | `"v22"`, `"v20"` | Major only. Never the patch version. |
| `timestamp` | `"2026-12-06T00:00:00.000Z"` (ISO 8601) | When the event occurred. |

That is **five top-level fields** (`api_key`, `event`, `distinct_id`, `properties`, `timestamp`); inside `properties` there are three base fields (`version`, `os`, `node`), plus `command` on `cli_command` events. Inputs are sanitised before sending: `command` must match `^[a-z0-9][a-z0-9_-]{0,39}$` (otherwise `"other"`), `version` must be semver-ish (otherwise `"unknown"`), `os` is bucketed to `linux`/`macos`/`win`/`other`, and `node` is major only (`v22`). Events other than the accepted kinds are dropped before any request. We deliberately do NOT send:

- `os_release` (kernel version) — too granular, fingerprintable
- `arch` (x64 / arm64) — useful for arm64 bugs but rare; ask via `doctor` if needed
- `duration_ms` — interesting but not crucial for v1
- IP, hostname, MAC address, machine UUID, hardware fingerprint — all NEVER

`distinct_id` is `sha256(sessionId).slice(0, 16)`. The session id itself never leaves the machine — only the hash does.

**Error events.** The sender also accepts a `cli_error` event kind carrying `properties.error_class` (no message, no stack), and the module exports `trackError` for embedders. **No CLI code path emits `cli_error` today**: every command invocation sends one `cli_command` ping. The consent prompt lists "error class names" because the envelope can carry them, not because the CLI is currently sending them.

We use the metric to:
- Detect when a release is regressing (e.g. version X has 5× the error rate of version X-1)
- Prioritize feature work (which commands matter most)
- Track adoption (downloads × DAU)

### What the usage ping never carries

- Prompts you type into the REPL
- Model responses (text, thinking, tool args, tool output)
- File contents read or written by tools
- API keys for model providers
- File paths, home-directory paths or OS usernames
- Per-call cost or token counts

## Opt-in flow

When you first run `dirgha` after upgrading to a version that ships telemetry, you see a one-screen consent prompt:

```
  ◈ Enable telemetry?
  Usage ping — 5 fields per command:
    version, command, os bucket (linux/macos/win), node major, error class
  Audit sync — while logged in to a gateway, each turn's audit records
    (tool, action, resource path, decision, masked inputs) go to that gateway.
  The usage ping never carries prompts, responses, file contents or API keys.
  Read more: docs/privacy/CLI-TELEMETRY.md

  Enable telemetry? [y / N / r=read full policy]:
```

Default answer (Enter): **no**. Answering `y` persists `telemetry.enabled: true` and records the audit-sync opt-in for the current gateway (`DIRGHA_GATEWAY_URL`, default `https://api.dirgha.ai`) under `telemetry.auditSync.gateways` in `~/.dirgha/config.json` (plus `telemetry.consentSeen` so it is not asked again). Answering `n` leaves both off. If `DIRGHA_TELEMETRY` is set to `0`, `false`, or `off`, the prompt is skipped and nothing is written.

## Commands

```bash
dirgha telemetry status     # Show: enabled? disabled by env? endpoint? session_id (masked)? audit sync?
dirgha telemetry enable     # Opt in: usage ping + audit sync for the current gateway (env override still wins)
dirgha telemetry disable    # Opt out of both (default); clears every gateway audit-sync opt-in
dirgha telemetry endpoint <url>   # Override usage-ping endpoint (self-hosted collector)
```

`dirgha telemetry enable` records the opt-in for the gateway base URL in effect at that moment: `DIRGHA_GATEWAY_URL` if set, otherwise `https://api.dirgha.ai`. Pointing `DIRGHA_GATEWAY_URL` at a different gateway later leaves audit sync off for that gateway until you run `dirgha telemetry enable` with it. `dirgha telemetry disable` sets `telemetry.enabled: false` and clears `telemetry.auditSync.gateways`.

## Environment variables

| Variable | Effect | Default |
|---|---|---|
| `DIRGHA_TELEMETRY=0\|false\|off` | Hard kill switch: no usage ping, no audit sync, no consent prompt, and span opt-in is overridden | unset |
| `DIRGHA_TELEMETRY=1` | Nothing on its own — explicit opt-in is still required | unset |
| `DIRGHA_TELEMETRY_DEBUG=1` | Print swallowed sender errors to stderr | unset |
| `DIRGHA_NO_UPDATE_CHECK=1` | Skip the registry version lookup | unset |
| `DIRGHA_OBSERVABILITY=1`, `DIRGHA_OTEL_SPANS=1` | Opt into local span export | off |
| `DIRGHA_OTEL_EXPORTER=console\|file` | Span exporter | `file` |
| `DIRGHA_OTEL_SPANS_FILE` | Span file path | `~/.dirgha/traces/spans.jsonl` |
| `DIRGHA_GATEWAY_URL` | Base URL for audit sync; audit sync must be opted in for this gateway | `https://api.dirgha.ai` |
| `DIRGHA_AUDIT_DEBUG=1` | Print failed audit-sync pushes to stderr | unset |
| `DIRGHA_COST_LEDGER_FILE` | Local cost-ledger path (never sent) | `~/.dirgha/cost/ledger.jsonl` |

## Environment kill switch

`DIRGHA_TELEMETRY=0` (also `false` or `off`, case-insensitive) forces telemetry off even when `~/.dirgha/config.json` has `telemetry.enabled: true`. When set:

- `sendEvent` / `trackCommand` return `false` before any URL guard or network request.
- Audit sync sends nothing, even when logged in and opted in for the gateway.
- `dirgha telemetry status` reports that telemetry is disabled by environment.
- `dirgha telemetry enable` still saves the preference, and explains that the environment variable is currently forcing telemetry off.
- The first-run consent prompt is not shown and `consentSeen` is not written.

`DIRGHA_TELEMETRY=1` alone does **not** enable telemetry; explicit opt-in is still required.

## Crash reports

`dirgha doctor --send-crash-report` is the explicit one-time crash report flow, implemented in [src/telemetry/crash-report.ts](../../src/telemetry/crash-report.ts). It is not gated by the telemetry toggle: the preview is the consent. The bundle contains:

- CLI version, OS bucket (`linux`/`macos`/`win`/`other`), Node major version, timestamp
- The last error recorded in `~/.dirgha/last-error.json`: name, message with your home directory replaced by `~`, key-shaped strings and quoted spans replaced by `[REDACTED]`, and up to 8 stack frames (the preview shows the first 5)
- The last 5 audit entries: timestamp, kind, and a detail string truncated to 80 characters with your home directory replaced by `~`
- The **names** (never the values) of environment variables whose name starts with `DIRGHA_`, `NVIDIA_`, `OPENROUTER_`, `ANTHROPIC_`, `OPENAI_`, `GEMINI_`, `GROQ_` or `NODE_` **and** contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `AUTH`

It does **not** include `dirgha doctor` output, prompts, model responses, file contents, or API key values. The JSON bundle is printed for review before anything is sent, and the same bytes are what leaves the machine.

Choices: `y` sends, `N` (the default) cancels and sends nothing, `c` copies the bundle to the clipboard without touching the network, `q` quits. Non-interactive runs cancel unless you pass `--yes`. On a send attempt the CLI appends one record (timestamp, endpoint, byte count, preview hash, ok) to `~/.dirgha/audit/crash-sends.jsonl`.

The bundle goes to the same endpoint as the usage ping — `https://t.dirgha.ai/v1/cli` by default, or whatever `dirgha telemetry endpoint` set.

## Audit sync to the gateway

Audit sync is **opt-in and off by default**. Nothing is sent to a gateway on login. It runs only when all three conditions hold:

1. **Telemetry is enabled** — `telemetry.enabled: true` in `~/.dirgha/config.json` (set by `dirgha telemetry enable` or by answering `y` to the consent prompt), and `DIRGHA_TELEMETRY` is not `0`, `false` or `off`.
2. **The current gateway is opted in** — `telemetry.auditSync.gateways["<gateway-base>"] === true` in `~/.dirgha/config.json`. `dirgha telemetry enable` records this for the gateway base URL in effect at that moment (`DIRGHA_GATEWAY_URL`, default `https://api.dirgha.ai`); `dirgha telemetry disable` clears every gateway opt-in.
3. **You are logged in** — `~/.dirgha/credentials.json` holds an unexpired token.

When all three hold, the CLI pushes this machine's audit records for each agent turn to the gateway, which is what the web console's session log shows. The sender is [src/telemetry/gateway-push.ts](../../src/telemetry/gateway-push.ts), called from [src/kernel/agent-loop.ts](../../src/kernel/agent-loop.ts) at the end of each turn; the gate and toggle live in [src/cli/subcommands/telemetry.ts](../../src/cli/subcommands/telemetry.ts).

- **Destination**: `https://api.dirgha.ai/api/agent-sessions/<session-id>/logs`, or the same path under `DIRGHA_GATEWAY_URL` if you point the CLI at your own gateway. The opt-in is per gateway base URL: opting in `https://api.dirgha.ai` does not opt in any other gateway.
- **Transport**: one HTTPS POST per audit entry, with your bearer token, 5-second timeout, failures swallowed.
- **Body**: `kind`, `ts`, `payload`, `sessionId`. For a permission decision the payload carries the tool name, action, resource (a path or URL), the decision and rule ids, writable roots, and the tool inputs after the secret masker has run — that is, the same record the local audit log holds, not a summary.
- **When it is off**: by default (no opt-in), when telemetry is disabled (`dirgha telemetry disable`), when `DIRGHA_TELEMETRY=0|false|off`, before a login, after `dirgha logout` ([src/cli/subcommands/logout.ts](../../src/cli/subcommands/logout.ts) clears the credential), once the token expires, or when `DIRGHA_GATEWAY_URL` names a gateway that has not been opted in.
- **Retention**: the receiving route is not part of this repository, so no retention period can be verified from this tree. Treat these records as visible to whoever operates the gateway you are logged in to.

The telemetry toggle controls audit sync: with telemetry disabled (the default) or `DIRGHA_TELEMETRY=0`, no audit records are sent even when you are logged in and a gateway opt-in exists. Audit sync never carries the usage-telemetry envelope.

## Update check

Separately from telemetry, the CLI checks the npm registry (`registry.npmjs.org`) for a newer `@dirgha/code` at most once every 6 hours and prints a notice if one is available. No prompts, file contents, keys, or identifiers are sent — it is a plain version lookup, and the only local trace is a timestamp in `~/.dirgha/.last-update-check`. Opt out with `DIRGHA_NO_UPDATE_CHECK=1`. See [src/cli/update-check.ts](../../src/cli/update-check.ts).

## Offline spans

Local OpenTelemetry-compatible span export is off by default and has no network exporter: it writes to a local file or stdout. It deliberately excludes prompts, responses, tool arguments and file contents, but it does record tool names, durations and session/run ids in that local file. See [OBSERVABILITY](../OBSERVABILITY.md) §3.

## Self-hosted

If you run your own collector (accepting the same five-field JSON envelope), point the CLI at it:

```bash
dirgha telemetry endpoint https://collector.your-corp.example/v1/cli
dirgha telemetry enable
```

The override is stored in `~/.dirgha/config.json` under `telemetry.endpoint`, applies to the usage ping and to crash reports, and falls back to the documented default endpoint `https://t.dirgha.ai/v1/cli` when no endpoint is configured or the configured value is not an `http(s)` URL. It never falls back to a third-party host unless you explicitly configure one. Audit sync has its own base URL (`DIRGHA_GATEWAY_URL`) and its own per-gateway opt-in (`dirgha telemetry enable` with that gateway); it is not affected by this setting.

## Retention

- Anonymous usage events: **90 days** rolling, then aggregated into version-level metrics and the per-event row deleted.
- Crash bundles: **30 days** if you used `--send-crash-report`. Always deleted after the linked GitHub issue is closed.
- Audit-sync records: sent only after opt-in; retained by the gateway you are logged in to; that service is not in this repository, so check with its operator.
- Local spans, cost ledger and audit log: yours, on your disk, until you delete them.

## Compliance

- Salik Shah, the maintainer, is responsible for this processing
- We do not knowingly collect data from users under 13 (COPPA)
- EU users: lawful basis is consent (GDPR Art. 6(1)(a)); withdraw at any time via `dirgha telemetry disable` (stops the usage ping and audit sync) or `dirgha logout` (stops audit sync)
- India users: comply with DPDP 2023 — consent-based processing, deletion on request to `hello@dirgha.ai`

## Source

This page, the consent prompt copy and the senders are open source in the public [Dirgha-AI/dirgha](https://github.com/Dirgha-AI/dirgha) repository. Audit them in [src/telemetry/sender.ts](../../src/telemetry/sender.ts), [src/telemetry/crash-report.ts](../../src/telemetry/crash-report.ts), [src/telemetry/gateway-push.ts](../../src/telemetry/gateway-push.ts) and [src/observability/telemetry.ts](../../src/observability/telemetry.ts).

The tables above are not maintained by hand alone: [scripts/check-telemetry-docs.mjs](../../scripts/check-telemetry-docs.mjs) fails `npm run docs:gates` when a sender appears without a claim here, when this page names a host, field, event or call site the code no longer has, or when a backticked path in it stops existing. The claims it reads are the comments below.

<!-- telemetry-sender: path=src/telemetry/sender.ts endpoint=https://t.dirgha.ai/v1/cli gate=opt-in events=cli_command fields=api_key,event,distinct_id,properties,timestamp call_sites=src/cli/main.ts:trackCommand -->
<!-- telemetry-sender: path=src/telemetry/crash-report.ts endpoint=config gate=explicit-per-send events=none fields=version,os,node,ts,last_error,audit_tail,env_var_names call_sites=src/cli/subcommands/doctor.ts:runCrashReport -->
<!-- telemetry-sender: path=src/telemetry/gateway-push.ts endpoint=https://api.dirgha.ai gate=opt-in-per-gateway events=none fields=kind,ts,payload,sessionId call_sites=src/kernel/agent-loop.ts:flushAuditEntries -->
<!-- telemetry-sender: path=src/cli/update-check.ts endpoint=https://registry.npmjs.org gate=default-on events=none fields=none call_sites=src/cli/main.ts:update-check -->
