# Savvy computer-use surfaces

One typed bridge (`src/savvy/`) connects every Dirgha surface to the
standalone Savvy computer-use engine. Surfaces never spawn a process or call
the network directly; they receive a `SavvyTaskClient` and fail closed when
the engine is absent.

## Architecture

```
                         ┌──────────────────────────────────────┐
                         │  src/savvy/bridge.ts (facade)        │
                         │  createSavvyClient() · redaction     │
                         │  approval gate · unavailable client  │
                         └───────────────┬──────────────────────┘
                                         │ SavvyTaskClient
             ┌───────────────────────────┼───────────────────────────┐
             │                           │                           │
   ┌─────────▼─────────┐      ┌──────────▼──────────┐      ┌─────────▼─────────┐
   │ SavvyProcessAdapter│      │  SavvyHttpAdapter   │      │ FakeSavvyTaskClient│
   │ argv-only spawn    │      │ loopback-only JSON  │      │ tests/offline demo │
   │ shell:false        │      │ /task/* + SSE       │      │ no I/O             │
   └─────────┬─────────┘      └──────────┬──────────┘      └────────────────────┘
             │ savvy task CLI             │ local task API
             ▼                            ▼
   ┌──────────────────────────────────────────────────────────────┐
   │ Savvy engine (separate repo) — `savvy doctor`, `savvy task  │
   │ start|status|pause|resume|stop|inject|respond|events|...`    │
   │ plus the loopback `/task/...` HTTP + SSE server (PR #21)     │
   └──────────────────────────────────────────────────────────────┘

Surfaces (all over the same contract):
  CLI       dirgha computer start|status|pause|stop|inject|respond|events|screenshot
            /computer slash command (REPL) — approval bus + JSON envelope for agents
  Desktop   desktop/src/features/computer/ComputerUsePanel (desktop tasks)
            SavvyBrowserBridge implements the D11 BrowserBridge (browser panel)
  Mobile    mobile/www/computer/ (status, events, approve/deny, screenshots)
```

## Contract

`SavvyTaskClient` (`src/savvy/contract.ts`, mirrored in
`desktop/src/features/computer/savvyClient.ts` and
`mobile/www/computer/fake-client.js`):

| Method | Purpose | Approval |
| --- | --- | --- |
| `health()` | engine availability + honest reason | no |
| `capabilities()` | task control / screenshots / surfaces | no |
| `startTask({intent,target?})` | start a computer-use task | **yes** |
| `pause(taskId)` | take over / pause | no (safety) |
| `stop(taskId)` | stop the task | no (safety) |
| `inject({taskId,text})` | add guidance mid-task | **yes** |
| `respond({taskId,approvalId,decision})` | answer a pending input request | **approve** yes, **deny** no |
| `status(taskId)` | task snapshot | no |
| `events(taskId,{after?})` | redacted event log | no |
| `screenshots(taskId)` | screenshot artifact references (bytes only when a transport carries them) | no |

`respond` answers an engine **input request**: the surface's `approve`/`deny`
is sent as the `/task/respond` message bound to the request id. Engine
approval ids are a separate capability — minted with `POST /task/approval`
(`SavvyHttpAdapter.issueApproval`) and consumed by `POST /task/action`
(`submitAction`) — so a surface must not treat an `ap-…` id as an input
request id.

Every failure is a `SavvyBridgeError` with a machine-readable code and a
visible reason. Engine codes are passed through verbatim: `unauthorized`,
`invalid_token_file`, `task_not_found`, `task_exists`, `invalid_transition`,
`invalid_action`, `invalid_request`, `invalid_json`, `invalid_body`,
`payload_too_large`, `length_required`, `unsupported_transfer_encoding`,
`approval_required`, `approval_denied`, `gate_block`, `unknown_request`,
`request_already_answered`, `unsupported_action`, `screenshot_unsupported`,
`not_found`, `method_not_allowed`, `cancelled`, `internal_error`. Bridge-local
codes remain `engine_unavailable`, `invalid_endpoint`, `invalid_response`,
`command_failed`, `timeout`, `http_error`, `conflict`, `unsupported`. The list
lives once in `src/savvy/contract.ts` and is pinned to the engine's documented
list by `src/savvy/__tests__/contract.test.ts`.

## Transports

### Process adapter (`src/savvy/processAdapter.ts`)

- Spawns the `savvy` executable with `shell: false` and an argv array; no
  value is ever interpolated into a shell command. Output is capped at 8 MiB
  and every call has a timeout.
- Health and capability probes use the engine's real CLI:
  `savvy doctor --json`, `savvy task --help`, and a capture probe — a
  throwaway task in its own temp `--state-dir` plus
  `savvy task screenshots --capture --task-id <id>`. The task grammar's
  `--help` exits 0 even on a dry-run adapter whose `capture()` refuses, so
  `capabilities.screenshots` is true only when that capture exits 0.
- `startTask` runs the engine's governed model loop when a model endpoint is
  configured (`savvy.model`/`baseUrl` from config; `savvy run` needs one of
  `--base-url` or `--script`):
  `savvy run --instruction <text> --json [--model <id>] [--base-url <url>]
  [--api-key-env <VAR>]`. The `RunResult` is mapped onto a task snapshot
  (`status: "done"` → `completed`, anything else → `failed` with the engine's
  `reason`/`final_text`), events derived from its steps, and an empty
  screenshot list, all kept in memory for the adapter's lifetime. The run is
  synchronous: `status`/`events`/`screenshots` answer from that record, and
  `pause`/`inject`/`respond` refuse with `unsupported`. Without a configured
  endpoint `startTask` falls back to `savvy task start --goal <text>
  [--task-id <id>]`, which is a lifecycle record only.
- Task verbs spoken (argv contract from `task_cli.py`; the CLI prints JSON on
  stdout and has no `--json` flag except `savvy run`):
  - `savvy task start --goal <text> [--task-id <id>]`
  - `savvy task status|pause|stop --task-id <id>`
  - `savvy task inject --task-id <id> --message <text>`
  - `savvy task respond --task-id <id> --request-id <id> --message <text>`
  - `savvy task events --task-id <id> [--after <seq>] [--limit <n>]` → `{ task_id, events }`
  - `savvy task screenshots --task-id <id>` → `{ task_id, screenshots }`
- `--target` is a **surface** concept: the engine stores a `goal` only, so the
  target is validated locally and never guessed into an argv flag.
- A missing executable returns `health().available = false` with the spawn
  error. A non-zero exit carrying `{"error","code"}` on stderr becomes that
  engine code (`task_not_found`, `invalid_transition`, …); unparseable stderr
  stays `command_failed` with the redacted text.

### HTTP adapter (`src/savvy/httpAdapter.ts`)

- Loopback only (`localhost`, `127.0.0.1`, `::1`). Any other host — including
  `0.0.0.0` and LAN addresses — is refused with `invalid_endpoint` before a
  request is made, matching the engine's own bind rule unless
  `allowNonLocalEndpoints: true` (CLI env: `DIRGHA_SAVVY_ALLOW_REMOTE=1`).
  URL credentials are always refused.
- **Auth.** Bearer token from `token` (tests/embedding) or a regular,
  non-symlink **0600** `tokenFile` (`DIRGHA_SAVVY_TOKEN_FILE` /
  `SAVVY_TASK_TOKEN_FILE`). The file is validated at construction and re-read
  on every request, so rotation/deletion fails closed with
  `invalid_token_file`. Contents are never logged or included in an error
  reason.
- **Routes** (exact engine table, also served under `/v1/task/...`):
  `POST /task/start`, `GET|POST /task/status`, `POST /task/pause`,
  `POST /task/resume`, `POST /task/stop`, `POST /task/inject`,
  `POST /task/respond`, `POST /task/request-input`, `GET|POST /task/events`,
  `GET /task/events/stream` (SSE), `GET|POST /task/screenshots`,
  `POST /task/action`, `POST /task/approval`. The table is exported as
  `SAVVY_HTTP_ROUTES`/`SAVVY_HTTP_ROUTE_TABLE`.
- **Bodies** are strict on write (documented snake_case fields only, unknown
  action fields refused as `invalid_action`); replies tolerate unknown fields.
  Errors are `{"error","code"}` mapped onto the typed codes; HTTP status is
  preserved and the engine code in `engineCode`.
- **SSE.** `streamEvents()` reads the `id:`/`event:`/`data:` framing, ignores
  `: keepalive` comments, reassembles frames split across chunks, supports
  `Last-Event-ID`, and fails closed if the `event:` field disagrees with the
  payload `kind`.
- Unreachable engine → `health()` reports unavailable; task calls throw
  `engine_unavailable`; a hung request throws `timeout`.

### Fake adapter (`src/savvy/fakeAdapter.ts`)

In-memory client for tests and offline demos; can be switched to unavailable
to exercise honest offline states. No process, socket, or engine runs.

## Security

- **Approvals.** `createApprovedSavvyClient` wraps a client so `startTask`,
  `inject` and approving (`respond` with `approve`) go through the existing
  approval bus (`src/safety/approval-bus.ts`). Denial, timeout, or no
  subscriber blocks dispatch with `approval_denied`. In non-interactive
  `--json` CLI mode the command fails closed with `APPROVAL_REQUIRED`
  instead of auto-approving. The `/computer` slash command uses the session
  approval bus and refuses mutating verbs when none is attached.
- **Redaction.** `src/savvy/redact.ts` masks bearer/basic tokens, provider
  key prefixes, JWTs, PEM private keys, URL userinfo and `key=value` secrets
  in event messages and approval payloads before they leave the adapter.
  Desktop and mobile views redact again at render time as defense in depth.
- **Fail closed.** Unknown phases/kinds/levels, missing fields, malformed
  JSON, non-array event/screenshot payloads and missing fields all throw
  `invalid_response`; nothing is silently defaulted into success.

## Honesty: what works today vs what is contract

- **Shipped by the engine now (PR Dirgha-AI/savvy#21):** the local task API is
  real — `savvy task start|status|pause|resume|stop|inject|respond|events|
  screenshots` over a `TaskService`, plus the loopback `/task/...` HTTP + SSE
  server (`savvy task serve`) with 0600 token auth. The process and HTTP
  adapters speak that surface; `src/savvy/__tests__/contract.test.ts` pins the
  TS route table to a fixture copied from `docs/task-api.md`, so engine drift
  fails loudly.
- **The engine still has no live screen control in core.** Its default
  adapter is dry-run: actions are gated and receipted but not dispatched, and
  screenshot capture fails closed with `screenshot_unsupported` (HTTP 501).
  `savvy task screenshots` therefore lists receipt-referenced artifact
  metadata only — no pixel bytes and no dimensions. The HTTP adapter maps
  that honestly (`data` is empty, `width`/`height` are 0, `sha256`/
  `artifactSize`/`receiptHash` are populated), and `dirgha computer
  screenshot --out` refuses with `screenshot_unsupported` instead of writing
  an empty file. Only the fake adapter (tests/offline demos) carries bytes.
- **`target` is not an engine concept.** The engine stores a `goal`; the
  bridge validates `desktop|browser|terminal|phone` locally and does not send
  a `--target` flag the engine would reject.
- **`respond` ≠ engine approvals.** The surface `respond` maps onto the
  engine's input-request reply (`/task/respond` with `request_id` + `message`).
  Engine approval ids (`ap-…`) are minted by `POST /task/approval` and
  consumed by `POST /task/action`; those two verbs are implemented on
  `SavvyHttpAdapter` (`issueApproval`, `submitAction`) but not yet exposed as
  CLI verbs, so the CLI's approval-bus flow stays local.
- **Capabilities are inferred, not queried.** The task API has no
  `/capabilities` route; the HTTP adapter reports `taskControl: true` after an
  authenticated `GET /task/status` (even a `task_not_found` proves the API is
  up), and `screenshots` only when the embedding caller declares
  `screenshotsSupported`.
- **Approvals are process-local in the engine.** Restarting `savvy task serve`
  drops issued approval ids; flows that need multi-request approvals must use
  the running server mode.
- **Desktop:** the computer-use panel, browser-panel Savvy adapter and
  offline state are wired and tested with fakes; `SidePane` hands the
  inspector a live `SavvyTaskClient` over the app-server's `savvy/task`
  RPC (`desktop/src/features/computer/rpcSavvyClient.ts`). Screenshots
  from that RPC carry artifact metadata only (id, media type, capture
  time, sha256), so the panel shows a 0-byte artifact until a byte fetch
  exists; when no `savvyClient` is attached the browser tab keeps its
  iframe renderer and the computer tab shows the unavailable state.
- **Mobile:** the view runs over the fake adapter in tests and over no
  client in the app (honest offline state); a paired-host HTTP client is
  not wired yet.

## Surfaces

### CLI

`dirgha computer <verb>` (`src/cli/subcommands/computer.ts`) emits one JSON
envelope line (`{ok:true,data}` / `{ok:false,error:{code,message,hint?}}`)
in `--json` or non-TTY mode. `dirgha computer --help` lists verbs.
`/computer <verb>` (`src/cli/slash/computer.ts`) uses the REPL approval bus
via `SlashContext.getApprovalBus()`.

**One-step setup.** `dirgha computer setup [--model <id>] [--base-url <url>]
[--dry-run] [--json]` (`src/cli/subcommands/computer-setup.ts`) takes a fresh
install to a working engine in four reported steps:

1. `engine` — detect `savvy`; when missing, `pip install --user --upgrade
   dirgha-savvy==0.2.1` (the pin is the `SAVVY_VERSION` constant in
   `computer-setup.ts`; falling back to a dedicated virtualenv at
   `~/.dirgha/savvy-venv` when the system Python refuses user installs) and
   record `savvy.bin` in `~/.dirgha/config.json` when the console script lands
   outside PATH. Detection order is `SAVVY_BIN`, recorded `savvy.bin`, PATH.
2. `model` — resolve the profile with `savvy models show <id> --json` (a
   warning when the installed engine predates the command) and probe
   `<base-url>/models`; an unreachable model server is a warning because the
   engine is dry-run by default.
3. `enable` — write `savvy.enabled = true` plus `savvy.model` and
   `savvy.baseUrl` into `~/.dirgha/config.json`.
4. `smoke` — run `savvy doctor --json` and `savvy demo --quiet`.

`--dry-run` installs nothing, writes nothing and runs no engine command. The
launcher (`bin/dirgha.mjs`) routes these Savvy sub-verbs to the TypeScript CLI;
the bare `dirgha computer` verb stays the native-host workstation inspection.

`--api-key-env <VAR>` names the environment variable holding a hosted
OpenAI-compatible endpoint's key: the key is read from the environment for the
`/models` probe and is never written to config or printed; only the variable
name is recorded (`savvy.apiKeyEnv`). `SavvyProcessAdapter` forwards the
recorded selection to every engine process it spawns: `savvy.model` as
`SAVVY_GROUNDER_MODEL` (the variable Savvy reads), `savvy.baseUrl` as
`SAVVY_BASE_URL`, `savvy.apiKeyEnv` as `SAVVY_API_KEY_ENV`, and the key's
value copied from that variable into `SAVVY_API_KEY` (never into argv).
`savvy run` still takes `--base-url`/`--model`/`--api-key-env` explicitly, and
the setup report prints that exact command in its next steps.

### Desktop

`desktop/src/features/computer/ComputerUsePanel.tsx` renders at three widths
(`narrow` <640, `medium` <1080, `wide`), with an agent-control banner
(phase, task id, target, current step), Stop / Take over / Refresh,
pending approvals (Approve / Deny), a redacted event log and screenshots as
artifacts. `SavvyBrowserBridge` implements the existing `BrowserBridge`
(`load`, `runStep`, `screenshot`, console log, `setAgentControl`, optional
`stop`) so the D11 browser panel uses Savvy when a client is supplied.

When the engine is unavailable the panel renders `ComputerUseSetup.tsx`: a
model-profile select, an optional model server URL, and a **Set up computer
use** button that calls the sidecar's `savvy/setup` RPC (which runs
`dirgha computer setup --json` argv-only and returns the report). Each step
renders with pass / warn / fail / skipped, its reason and hint, and the next
steps; a successful setup re-checks the engine. Browser-only builds with no
runtime show the `dirgha computer setup` command instead of a button.

### Mobile

`mobile/www/computer/index.html` + `computer-view.js`: status, events,
approve/deny for pending approvals, screenshot list, and an honest offline
state with disabled controls when no bridge is connected.

## Tests

```bash
npx vitest run src/savvy src/cli/subcommands/__tests__/computer.test.ts src/cli/subcommands/__tests__/computer-setup.test.ts \
  src/cli/slash/__tests__/computer.test.ts --config vitest.offline.config.ts
npx vitest run mobile/www/computer --config vitest.offline.config.ts
(cd desktop && npx vitest run src/features/computer --config vite.config.ts)
npx tsc --noEmit -p tsconfig.json
(cd desktop && npx tsc --noEmit -p tsconfig.json)
```
