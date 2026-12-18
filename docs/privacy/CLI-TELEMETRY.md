# Dirgha CLI — Telemetry Privacy

**Effective date**: 2026-04-28
**Audience**: any user of `@dirgha/code`
**Scope**: anonymous usage telemetry + opt-in crash reports

## TL;DR

- **Telemetry is OFF by default.** Nothing is sent until you explicitly opt in.
- **We never send**: prompts, model responses, file contents, API keys, OS usernames, file paths inside your home dir.
- **We may send (only if enabled)**: CLI version, OS family (linux/macos/win), Node major version, command name, error class names (no stacktraces).
- **Crash reports are a separate prompt** that fires only when `dirgha doctor --send-crash-report` is run by you.
- You can disable telemetry at any time with `dirgha telemetry disable`, or force it off for a process with `DIRGHA_TELEMETRY=0` (also accepts `false` or `off`, case-insensitive).

## What we send (when enabled) — the *minimum* possible

Each ping is a single HTTP POST to `https://t.dirgha.ai/v1/cli` (the default endpoint; override it with `dirgha telemetry endpoint <url>`). This matches `src/telemetry/sender.ts` exactly. The JSON body contains exactly these top-level fields and no others:

| Field | Example | Why we need it |
|---|---|---|
| `api_key` | public project capture key (write-only) | Public capture key for the project (`phc_...` prefix, write-only). It allows event capture only, not data read, and is not a secret or user data. |
| `event` | `"cli_command"` or `"cli_error"` | Tells us what kind of ping this is |
| `distinct_id` | hash of session id (16 hex) | Counts unique users. |
| `properties.version` | `"1.7.12"` | To detect when a release regresses |
| `properties.command` | `"ask"`, `"doctor"`, `"telemetry"` | To know which features are used |
| `properties.os` | `"linux"`, `"macos"`, `"win"`, or `"other"` | OS-specific bug triage. Coarse — never a kernel version. |
| `properties.node` | `"v22"`, `"v20"` | Major only. Never the patch version. |
| `properties.error_class` | `"TypeError"`, `"AbortError"` | **Only on error events.** No message, no stack. |
| `timestamp` | `"2026-12-06T00:00:00.000Z"` (ISO 8601) | When the event occurred. |

That is **five top-level fields** (`api_key`, `event`, `distinct_id`, `properties`, `timestamp`); inside `properties` there are three base fields (`version`, `os`, `node`), plus `command` on `cli_command` events (also optional on `cli_error` events) and `error_class` only on `cli_error` events. That's it. Inputs are sanitised before sending: `command` must match `^[a-z0-9][a-z0-9_-]{0,39}$` (otherwise `"other"`), `error_class` must match `^[A-Za-z][A-Za-z0-9_.-]{0,59}$` (otherwise `"Error"`), `version` must be semver-ish (otherwise `"unknown"`), `os` is bucketed to `linux`/`macos`/`win`/`other`, and `node` is major only (`v22`). Events other than `cli_command` and `cli_error` are dropped before any request. We deliberately do NOT send:

- `os_release` (kernel version) — too granular, fingerprintable
- `arch` (x64 / arm64) — useful for arm64 bugs but rare; ask via `doctor` if needed
- `duration_ms` — interesting but not crucial for v1
- IP, hostname, MAC address, machine UUID, hardware fingerprint — all NEVER

`distinct_id` is `sha256(sessionId).slice(0, 16)`. The session id itself never leaves the machine — only the hash does.

We use the metric to:
- Detect when a release is regressing (e.g. version X has 5× the error rate of version X-1)
- Prioritize feature work (which commands matter most)
- Track adoption (downloads × DAU)

## What we do NOT send

- Prompts you type into the REPL
- Model responses (text, thinking, tool args, tool output)
- File contents read or written by tools
- API keys (Anthropic/OpenAI/etc.)
- File paths if they include your home directory or username
- Per-call cost or token counts

## Opt-in flow

When you first run `dirgha` after upgrading to a version that ships telemetry, you see a one-screen consent prompt:

```
  ╭──────────────────────────────────────────────────────────╮
  │ Anonymous usage telemetry?                              │
  │                                                          │
  │ Help us catch regressions by sending: CLI version, OS,  │
  │ Node version, command names, error class names.         │
  │                                                          │
  │ We never send: prompts, responses, file contents, keys. │
  │                                                          │
  │ [y]es / [n]o / [r]ead full policy                       │
  ╰──────────────────────────────────────────────────────────╯
```

Default answer (Enter): **no**. The choice is persisted to `~/.dirgha/config.json` under `telemetry.enabled` (plus `telemetry.consentSeen` so it is not asked again). If `DIRGHA_TELEMETRY` is set to `0`, `false`, or `off`, the prompt is skipped and nothing is written.

## Commands

```bash
dirgha telemetry status     # Show: enabled? disabled by env? endpoint? session_id (masked)
dirgha telemetry enable     # Opt in (persists the preference; env override still wins)
dirgha telemetry disable    # Opt out (default)
dirgha telemetry endpoint <url>   # Override endpoint (self-hosted collector)
```

## Environment kill switch

`DIRGHA_TELEMETRY=0` (also `false` or `off`, case-insensitive) forces telemetry off even when `~/.dirgha/config.json` has `telemetry.enabled: true`. When set:

- `sendEvent` / `trackCommand` return `false` before any URL guard or network request.
- `dirgha telemetry status` reports that telemetry is disabled by environment.
- `dirgha telemetry enable` still saves the preference, and explains that the environment variable is currently forcing telemetry off.
- The first-run consent prompt is not shown and `consentSeen` is not written.

`DIRGHA_TELEMETRY=1` alone does **not** enable telemetry; explicit opt-in is still required.

## Crash reports

`dirgha doctor --send-crash-report` is the explicit one-time crash report flow. It bundles:
- The most recent `~/.dirgha/audit/*.jsonl` entries
- Stacktrace from the last failed run
- Output of `dirgha doctor` (sanitised — masks env vars whose names contain `KEY`, `TOKEN`, `SECRET`)

You see the bundle preview before it sends. Cancel before submit and nothing leaves the machine.

## Update check

Separately from telemetry, the CLI checks the npm registry (`registry.npmjs.org`) for a newer `@dirgha/code` at most once every 6 hours and prints a notice if one is available. No prompts, file contents, keys, or identifiers are sent — it is a plain version lookup. Opt out with `DIRGHA_NO_UPDATE_CHECK=1`.

## Self-hosted

If you run your own collector (accepting the same five-field JSON envelope), point the CLI at it:

```bash
dirgha telemetry endpoint https://collector.your-corp.example/v1/cli
dirgha telemetry enable
```

The override is stored in `~/.dirgha/config.json` under `telemetry.endpoint`. If no endpoint is configured (or it is not an `http(s)` URL), the sender falls back to the documented default endpoint `https://t.dirgha.ai/v1/cli` (operated by Salik Shah, the maintainer). It never falls back to a third-party host unless you explicitly configure one.

## Retention

- Anonymous events: **90 days** rolling, then aggregated into version-level metrics and the per-event row deleted.
- Crash bundles: **30 days** if you used `--send-crash-report`. Always deleted after the linked GitHub issue is closed.

## Compliance

- Salik Shah, the maintainer, is responsible for this processing
- We do not knowingly collect data from users under 13 (COPPA)
- EU users: lawful basis is consent (GDPR Art. 6(1)(a)); withdraw at any time via `dirgha telemetry disable`
- India users: comply with DPDP 2023 — consent-based processing, deletion on request to `hello@dirgha.ai`

## Source

This document, the prompt copy, and the telemetry sender are open-source and live in the public Dirgha-AI/dirgha-code repository. Audit it: `tools/telemetry/`.
