# CLI lifecycle hooks, headless run contract, and shell completions

<!-- evidence: src/cli/__tests__/run-headless.test.ts src/cli/subcommands/__tests__/completion-install.test.ts src/cli/subcommands/__tests__/completion.test.ts -->

This document defines three stable CLI surfaces:

1. **Lifecycle hooks** configured in `~/.dirgha/config.json` (or a trusted
   project `.dirgha/config.json`).
2. **Headless `dirgha run`** with `text`, `json`, and schema-validated
   `stream-json` output plus stable exit codes.
3. **Shell completions** and the install script for bash, zsh, and fish.

## 1. Lifecycle hooks

### Configuration

```json
{
  "hooks": {
    "failurePolicy": "fail_closed",
    "session_start": [
      { "command": "node ./hooks/session-start.mjs", "timeout": 5000 }
    ],
    "pre_tool": [
      { "command": "node ./hooks/guard.mjs", "matcher": "^(shell|fs_write)$", "timeout": 2000 }
    ],
    "post_tool": [
      { "command": "node ./hooks/audit-tool.mjs", "onFailure": "warn" }
    ],
    "turn_end": [
      { "command": "node ./hooks/turn-end.mjs", "timeout": 3000 }
    ],
    "session_end": [
      { "command": "node ./hooks/session-end.mjs" }
    ]
  }
}
```

Each entry supports:

| Field | Meaning |
|---|---|
| `type` | Transport: `command` (default) or `http`. Inferred as `http` when `url` is set. |
| `command` | Command hooks: executable and arguments, split on whitespace (no shell interpretation). |
| `url` | HTTP hooks: absolute `http(s)` URL that receives the event JSON as a POST body. |
| `headers` | HTTP hooks: extra request headers (names must be valid tokens; values must not contain CR/LF). |
| `secret` | HTTP hooks: HMAC-SHA256 signing secret, sent as `X-Dirgha-Signature: sha256=<hex>`. |
| `timeout` / `timeoutMs` | Bounded timeout in milliseconds. Default `10000`, capped at `300000`. |
| `matcher` | Optional regex applied to the tool name for `pre_tool` / `post_tool`. |
| `onFailure` | Per-hook policy override: `fail_closed` \| `warn` \| `ignore`. |

Canonical events: `session_start`, `session_end`, `turn_end`, `pre_tool`,
`post_tool`. Legacy keys (`before_turn`, `after_turn`, `before_tool_call`,
`after_tool_call`) are still accepted and map to the same runner.

### HTTP / webhook hooks

An HTTP hook POSTs the same JSON payload a command hook receives on stdin:

```json
{
  "hooks": {
    "pre_tool": [
      {
        "type": "http",
        "url": "https://hooks.example.com/dirgha",
        "headers": { "Authorization": "Bearer …" },
        "secret": "…",
        "timeout": 5000,
        "matcher": "^(shell|fs_write)$"
      }
    ]
  }
}
```

Request headers: `content-type: application/json`, `user-agent:
dirgha-hooks/1`, `x-dirgha-hook-event` (config key), `x-dirgha-hook-event-canonical`
(canonical event), `x-dirgha-hook-id` (first 16 hex of the body SHA-256, so
identical payloads carry the same id), any configured `headers`, and
`x-dirgha-signature: sha256=<hex>` when `secret` is set (HMAC-SHA256 over the
exact body bytes).

Response handling:

- **2xx** — the hook succeeded. A JSON body may veto the action with
  `{ "block": true, "reason": "…" }` or `{ "decision": "block", "reason": "…" }`;
  the veto blocks regardless of failure policy and is audited as `outcome:
  "vetoed"`.
- **non-2xx** — failure, with the HTTP status as the exit code.
- **timeout** — failure, exit `124`; **network error** — failure, exit `127`.
- **redirects** are not followed (a 3xx is a failure), and URLs with embedded
  credentials are rejected (use `headers`). An invalid URL is kept as a
  definition that fails closed under the configured policy instead of
  disappearing silently.

The failure policy, strict-profile clamp, matcher and audit rules are the same
as for command hooks; audit entries add `transport`, `url` and `statusCode`.
Query strings and fragments are redacted in the display command, the audit
`url` and dry-run output (invalid URLs are cut at the first `?` or `#`), and
response bodies are read through a bounded stream that stops at 64 KiB.

### Inspecting and testing hooks

```bash
dirgha hooks list [--json]
dirgha hooks test pre_tool --tool=fs_write --dry-run
dirgha hooks test pre_tool --tool=fs_write --payload='{"ticket":"ABC-1"}'
```

`hooks list` prints each configured hook's event, transport, target, timeout,
matcher and failure policy; query strings in URLs, header values and the
signing secret are never printed. `hooks test <event>` runs the matching hooks
through the same runner the agent loop uses and exits `1` when the event is
blocked. With `--dry-run` it prints the exact HTTP request (method, URL,
headers with credential-like values and the signature redacted, body) or the
command argv and stdin payload without sending or running anything.

### Payloads

Every hook receives one JSON object on stdin. The `event` field matches the
config key used (`pre_tool`, or legacy `before_tool_call`).

```json
{ "event": "pre_tool", "hookEvent": "pre_tool", "sessionId": "...", "call": { "id": "...", "name": "shell", "input": { "cmd": "ls" } } }
```

- `session_start`: `{ event, hookEvent, sessionId, cwd, model, mode, ts }`
- `session_end`: `{ event, hookEvent, sessionId, stopReason, turns, usage, ts }`
- `turn_end`: `{ event, hookEvent, turnIndex, usage }`
- `pre_tool`: `{ event, hookEvent, sessionId, call }`
- `post_tool`: `{ event, hookEvent, sessionId, call, result: { content, isError } }`

### Failure policy

A hook fails when it exits non-zero, times out (exit `124`), or cannot be
spawned (exit `127`). Policy is deterministic:

| Policy | Effect |
|---|---|
| `fail_closed` | Refuse the gated action / mark the run blocked (`dirgha run` exits `4`). |
| `warn` | Log to stderr and audit, then continue. |
| `ignore` | Audit only, then continue. |

Resolution order:

1. Profiles `safe-dev`, `team`, `enterprise`, and `robotics` always fail closed
   (per-hook/config overrides cannot weaken them).
2. Per-hook `onFailure`.
3. Config-level `hooks.failurePolicy`.
4. Default for `developer`: `fail_closed` for `session_start`, `pre_tool`, and
   legacy `before_turn`; `warn` for `session_end`, `turn_end`, and `post_tool`.

`pre_tool` failure blocks the tool before execution; the tool result carries
`[MODE BLOCK] hook pre_tool failed (...)`. `post_tool` fail-closed marks the
tool result as an error. `session_start` fail-closed aborts the run.

Every invocation (success or failure) is appended to
`~/.dirgha/audit/events.jsonl` as `kind: "hook"` with `event`, `sourceEvent`,
`command`, `exitCode`, `timedOut`, `policy`, `outcome`, and `durationMs`.

## 2. Headless `dirgha run`

```bash
dirgha run "summarise the repo" --output-format stream-json
dirgha run "list TODOs" --output-format json --max-turns 4
dirgha run "explain README" --output-format text
dirgha run "run the tests" --json   # alias for --output-format stream-json
```

Options: `--output-format <text|json|stream-json>`, `--json`, `-m/--model`,
`-s/--system`, `--max-turns`, `--mode <plan|act|yolo|verify|ask>`,
`--cwd <dir>`, `--max-identical-refusals <n>`, `--max-identical-errors <n>`,
`--max-repeated-tool-calls <n>`, `--max-identical-content-repeats <n>`,
`--max-turns-without-progress <n>`, `--max-no-progress-turns <n>`,
`--provider-timeout-ms <ms>`, `--max-wall-clock-ms <ms>`, `--no-mcp`, `--help`.

`dirgha run` uses the fail-closed headless permission engine and the same
lifecycle hooks as the interactive CLI (including `session_start` and
`session_end`).

### MCP servers in headless runs

`dirgha ask` and `dirgha run` load the same MCP configuration as the
interactive CLI: persistent servers in `~/.dirgha/mcp.json`, project
`.mcp.json` / `.cursor/mcp.json` (walking up from `--cwd`), and
`config.mcpServers` (which wins on a name collision), plus the opt-in Savvy
MCP injection. Bridged tools are named `<server>_<tool>` (for example
`shop_lookup_price`), are added to the headless allowlist by exact name, and
still pass through the headless permission engine and the Guard decision log
(one decision record and signed receipt per call when an identity key is
present). `--no-mcp` disables MCP loading for a run; clean mode never loads
MCP servers.

In the interactive TUI, `/mcp connect` and `/mcp list` show bridged tools as
`<server>_<tool>` and prompts as `<server>:<prompt>`. Tool-call transcript lines
preserve the same bridged tool name, so an MCP tool remains distinguishable from
a built-in tool even when both names contain underscores.

### Read-only MCP discovery

```bash
dirgha mcp list [--json]
dirgha mcp list <server> [tools|resources|prompts|templates] [--json]
dirgha mcp read <server> <uri> [--json]
dirgha mcp discover [server] [tools|resources|prompts|templates] [--json]
dirgha mcp inspect <server> [--json]
dirgha mcp list-tools [--json]
dirgha mcp list-prompts [--json]
# Equivalent aliases: --discover, --inspect, --list-tools, --list-prompts
dirgha mcp serve-review
```

Without a server name, `mcp list` reports configured server names and sources.
With a name, it opens the configured stdio or HTTP transport and returns the
server's real initialization information and selected tools, resources, prompts,
or resource templates. `read` returns only `resources/read` contents; discovery
does not invoke a tool or render a prompt into an agent turn. The lower-level
client also supports `prompts/get` for explicit callers. These inspection
commands always emit one standard JSON `ok`/`error` envelope; a missing server
is `NOT_FOUND`. Server diagnostics stay on stderr and transports close on both
success and error.

The typed `discover`/`inspect` summary contains `servers`, `inspections`,
`plugins: []` (MCP has no plugin transport), init/server metadata and
capabilities, and operation/connection failures by method/server. Tool projections carry the
actual bridged `<server>_<tool>` name, schema and `mcp-bridge` class. This
describes registration, not permission to execute: an agent still checks an
exact allowed name and its Guard policy. The summary exposes the client roots
list (`[]` by default), root-list-change support (`false`) and elicitation
support (`false`). Discovery observes initialize/list methods, never
`tools/call`; disabled servers do not spawn. A rejected/unsupported/timeout
inspection is an error with bounded diagnostics, not an empty success.

`mcp serve-review` serves only `pull_request_review.list`,
`pull_request_review.get`, and `pull_request_review.route`. `list`/`get` read
PR reviews and inline review comments through the repository's existing review
adapter. `route` selects a review plan locally from explicitly supplied files;
it does not submit it. Forge access uses the existing `gh`
CLI with explicit `GET` calls, argument arrays, a 10-second deadline, bounded
response capture and strict repository selectors. Review and inline-comment
reads paginate explicitly, with a 1,000-record bound per kind; an incomplete
inventory is refused rather than returned as complete. A namespaced review or
comment ID is read directly instead of searching only the first page. This is
a separate reviewer-only registry, not a widened built-in execution server.

Use `--mcp-config <path>` to overlay an explicit JSON `mcpServers` file on the
ambient registry; an explicit server entry overrides the same-named ambient
entry. `--timeout-ms <ms>` sets a per-request deadline from 1 to 2147483647 ms,
including response-body reading, rather than allowing a stalled stream to
survive the request. `--strict-mcp-config` requires the config flag and excludes
ambient persisted/project servers. `--strict-config` is its exact alias.
Normally discovery resolves the same
persisted, project and application configuration sources as a headless run.
Sensitive configuration is not emitted.
The client sends `notifications/initialized` and waits for its write before any
discovery request. Read-only client startup has a separate 5-second deadline;
`--timeout-ms` remains the individual request deadline. The client supplies no
filesystem roots by default, advertises no elicitation capability, and refuses
every server-to-client request except returning its explicitly empty roots
list. `--list-tools` and `--list-prompts` bound discovery to tools or prompts;
`--inspect <server>` selects one explicit configured server.

Each discovery response and accumulated list is bounded to 64 KiB; cursors stop
after 100 pages, and the emitted JSON envelope has the same byte ceiling.
Oversized results fail with a bounded error instead of an unbounded JSON
response. These discovery limits do not change persistent tool-session defaults
or the served-tool inventory.

### Loop guard and provider timeout

The loop guard's identical-failure thresholds default to 6 (`repeated_refusal`,
`repeated_error`, `repeated_content`) and 8 for `repeated_tool_call`, so a
normal test-fix-retest loop is not aborted; `no_progress_turns` stops six
consecutive turns with no successful tool call and `output_stagnation` stops
three identical assistant turns. Override per run with the `--max-*` flags
above, `DIRGHA_LOOP_GUARD_*` environment variables, or a `loopGuard` block in
`~/.dirgha/config.json` / `.dirgha/config.json` (flags win over env, env wins
over config).

### Tool control signals

Tools can return runtime control signals in `metadata.signal` (or the typed
`signal` field). A `question` signal carries `question` and optional `options`;
the agent loop awaits the configured question handler before ending the turn or
calling the provider again. The answer replaces the pending tool result with
`The user answered: <answer>`, and the turn resumes with that answer in context.
If no interactive handler is available, or the handler cannot answer, the loop
stops with a resumable `question_unanswered` checkpoint; run cancellation still
uses the normal aborted-stop path.

A `doom_loop` signal carries an optional `reason` and stops the loop immediately
with `stopReason: "loop"`, a `loop_detected` event, a clear error, and a resumable
checkpoint plus escalation whose trigger is `doom_loop`. The CLI prints the
checkpoint resume hint, so the user can continue after changing the repeated
action. `doom_loop` takes precedence over pending questions in the same tool
batch.

The provider request timeout defaults to 300 s for OpenRouter (other
providers keep their own defaults) and is configurable with
`--provider-timeout-ms <ms>`, `DIRGHA_PROVIDER_TIMEOUT_MS`, or
`providerTimeoutMs` in config.

`--max-wall-clock-ms <ms>` bounds the agent run and propagates cancellation to
the active provider or tool instead of abandoning that work with a promise race.
The value must be a positive integer no greater than 2147483647, Node's maximum
unclamped timer value. Lifecycle-hook subprocesses are still awaited and are not
independently cancellable by this timer. A run interrupted by this deadline
(or the `HeadlessRunOptions.signal`) returns `status: "interrupted"`,
`stopReason: "timeout"` (or `"interrupted"`), error code `RUN_STOPPED`, and
exit `3`. A caller that is already interrupted exits before constructing a
provider. Ordinary completed results and normal error output retain their
existing contracts. The terminal JSON result / `run_end` is held until MCP
shutdown, pending-write draining, session close, and lifecycle flushing finish;
live progress events continue to stream. Ancillary session/audit writes retain a
two-second best-effort drain bound.

Cancellation is cooperative: a tool that ignores its `AbortSignal`, or work
inside a delegated `task`, cannot be force-stopped by the executor. The shell
sends `SIGTERM` to its process group, escalates to `SIGKILL`, and does not claim
cleanup of descendants that detach from that group. MCP stdio close waits for
the server process to exit; it is direct-child cleanup, not recursive detached-
descendant cleanup. MCP initialization also is not currently linked to the run
stop signal: its existing per-request timeout (30 seconds by default, or the
server's configured `timeoutMs`) bounds startup before run cancellation is
observed.

### `stream-json` event envelope

One JSON object per line:

```json
{"v":1,"seq":0,"ts":"2026-12-19T00:00:00.000Z","type":"run_start","data":{"sessionId":"...","model":"...","cwd":"/repo","mode":"act","maxTurns":16}}
{"v":1,"seq":1,"ts":"2026-12-19T00:00:00.010Z","type":"agent_start","data":{"sessionId":"...","model":"..."}}
{"v":1,"seq":2,"ts":"2026-12-19T00:00:00.020Z","type":"turn_start","data":{"turnId":"t0-...","turnIndex":0}}
{"v":1,"seq":3,"ts":"2026-12-19T00:00:00.030Z","type":"text_delta","data":{"delta":"Hello"}}
{"v":1,"seq":4,"ts":"2026-12-19T00:00:00.040Z","type":"text_end","data":{}}
{"v":1,"seq":5,"ts":"2026-12-19T00:00:00.050Z","type":"usage","data":{"inputTokens":1,"outputTokens":1,"cachedTokens":0}}
{"v":1,"seq":6,"ts":"2026-12-19T00:00:00.060Z","type":"turn_end","data":{"turnId":"t0-...","stopReason":"end_turn"}}
{"v":1,"seq":7,"ts":"2026-12-19T00:00:00.070Z","type":"run_end","data":{"sessionId":"...","model":"...","status":"ok","stopReason":"end_turn","turns":1,"usage":{"inputTokens":1,"outputTokens":1,"cachedTokens":0,"costUsd":0},"exitCode":0,"text":"Hello"}}
```

Stable event types: `run_start`, `agent_start`, `turn_start`, `text_delta`,
`text_end`, `tool_start`, `tool_end`, `usage`, `turn_end`, `error`, `run_end`.
`seq` starts at `0` and increments by one. `data` is validated per type by
`src/cli/run-stream.ts` (`validateRunStreamEvent`, `parseRunStreamLine`,
`encodeRunStreamEvent`); an event that fails validation is never written. The
exported `RUN_STREAM_JSON_SCHEMA` documents the envelope for external
consumers.

### `json` result document

```json
{"v":1,"ok":true,"sessionId":"...","model":"...","status":"ok","stopReason":"end_turn","turns":1,"usage":{"inputTokens":1,"outputTokens":1,"cachedTokens":0,"costUsd":0},"text":"Hello"}
```

On failure `ok` is `false` and `error: { code, message }` is present
(`HOOK_BLOCKED`, `MAX_TURNS`, `EMPTY_OUTPUT`, `RUN_FAILED`, `RUN_STOPPED`). `error.message`
carries the last `error` event message when the run emitted one (for example a
provider timeout), not only the generic failure text. A loop-guard stop with no
assistant text is an error: `status: "error"`, `error.code: "EMPTY_OUTPUT"`,
exit `3`, and a stream-json `error` event with `reason: "empty_output"`.
Validated by `validateRunResultDocument`.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `2` | Usage error (missing prompt, unknown flag, invalid format/mode/max-turns/cwd). |
| `3` | Agent, provider, config-load, or internal run failure, including a loop-guard stop with no assistant text (`EMPTY_OUTPUT`). |
| `4` | A fail-closed lifecycle hook failed (action blocked or run aborted). |
| `75` | `EX_TEMPFAIL`: max turns reached. |

Precedence: a fail-closed hook violation yields `4`; max-turns yields `75`;
provider/run errors yield `3`. `docs/EXIT-CODES.md` records these alongside the
existing CLI codes.

## 3. Shell completions

`dirgha completion <bash|zsh|fish>` prints a completion script; the verb list
is generated from the subcommand manifest and top-level help. The script also
completes model ids and aliases after `-m`/`--model` and after
`dirgha models info|default`, and the `models` subcommands after
`dirgha models`.

Install with the script (no dependencies beyond bash):

```bash
scripts/install-completions.sh                 # detect $SHELL
scripts/install-completions.sh bash zsh fish   # install all three
scripts/install-completions.sh zsh --home /tmp/home --bin ./bin/dirgha.mjs
```

Install locations:

| Shell | Path |
|---|---|
| bash | `${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/dirgha` |
| zsh | `$HOME/.zsh/completions/_dirgha` (add to `fpath` if needed) |
| fish | `${XDG_CONFIG_HOME:-$HOME/.config}/fish/completions/dirgha.fish` |

The script writes atomically, verifies non-empty output, and is safe to
re-run. Set `DIRGHA_BIN` or pass `--bin` to select the executable.

## Verification

```bash
npx vitest run \
  src/hooks/__tests__/lifecycle.test.ts \
  src/cli/__tests__/run-headless.test.ts \
  src/cli/subcommands/__tests__/completion-install.test.ts \
  src/cli/subcommands/__tests__/completion.test.ts
npx tsc --noEmit -p tsconfig.json
```
