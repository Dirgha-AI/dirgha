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
   │ shell:false        │      │ /health /v1/tasks   │      │ no I/O             │
   └─────────┬─────────┘      └──────────┬──────────┘      └────────────────────┘
             │ savvy CLI                  │ local API
             ▼                            ▼
   ┌──────────────────────────────────────────────────────────────┐
   │ Savvy engine (separate repo, external; alpha ships doctor /  │
   │ demo / mcp — see "Honesty" below)                            │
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
| `respond({taskId,approvalId,decision})` | answer an engine approval request | **approve** yes, **deny** no |
| `status(taskId)` | task snapshot | no |
| `events(taskId,{after?})` | redacted event log | no |
| `screenshots(taskId)` | decoded screenshot bytes | no |

Every failure is a `SavvyBridgeError` with a machine-readable code
(`engine_unavailable`, `invalid_endpoint`, `invalid_response`,
`command_failed`, `timeout`, `http_error`, `not_found`, `approval_denied`,
`approval_required`, `unsupported`) and a visible reason.

## Transports

### Process adapter (`src/savvy/processAdapter.ts`)

- Spawns the `savvy` executable with `shell: false` and an argv array; no
  value is ever interpolated into a shell command. Output is capped at 8 MiB
  and every call has a timeout.
- Health and capability probes use the engine's real CLI:
  `savvy doctor --json`, `savvy task --help`, `savvy task screenshots --help`.
- Task verbs spoken (argv contract):
  - `savvy task start --json --intent <text> [--target <surface>] [--task-id <id>]`
  - `savvy task status|pause|stop --json --task <id>`
  - `savvy task inject --json --task <id> --text <text>`
  - `savvy task respond --json --task <id> --approval <id> --decision approve|deny`
  - `savvy task events --json --task <id> [--after <seq>]` → `{ "events": [...] }`
  - `savvy task screenshots --json --task <id>` → `{ "screenshots": [...] }`
- A missing executable returns `health().available = false` with the spawn
  error; a non-zero exit is `command_failed` with the redacted stderr.

### HTTP adapter (`src/savvy/httpAdapter.ts`)

- Loopback only (`localhost`, `127.0.0.1`, `::1`). A non-local base URL is
  refused with `invalid_endpoint` unless `allowNonLocalEndpoints: true`
  (CLI env: `DIRGHA_SAVVY_ALLOW_REMOTE=1`). URL credentials are always
  refused; an optional bearer token is never written into error reasons.
- Endpoints: `GET /health`, `GET /capabilities`,
  `POST /v1/tasks`, `GET /v1/tasks/:id`,
  `POST /v1/tasks/:id/{pause,stop,inject,respond}`,
  `GET /v1/tasks/:id/events?after=<n>`,
  `GET /v1/tasks/:id/screenshots`.
- Unreachable engine → `health()` reports unavailable; task calls throw
  `engine_unavailable`. Non-2xx replies carry status + redacted body.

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

- **Works today against the real engine repo:** `health()` via
  `savvy doctor --json` and capability probing via `savvy task --help`.
- **Contract, not yet shipped by the engine alpha:** the Savvy repo at this
  revision exposes `doctor`, `demo` and the dry-run stdio `mcp` server; it
  does **not** yet ship the `savvy task ...` CLI verbs or a local HTTP
  daemon. The process and HTTP adapters implement the documented contract
  above and are fully exercised against fake runners/fetch. Against an
  engine without task verbs, capabilities report `taskControl: false` and
  task calls fail closed with `command_failed` / `engine_unavailable`.
- **Desktop:** the computer-use panel, browser-panel Savvy adapter and
  offline state are wired and tested with fakes; the live app-server RPC
  that would hand the desktop a process/HTTP client is not part of this
  change (`Inspector` accepts an optional `savvyClient` prop; when absent
  the browser tab keeps its iframe renderer and the computer tab shows the
  unavailable state).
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

### Desktop

`desktop/src/features/computer/ComputerUsePanel.tsx` renders at three widths
(`narrow` <640, `medium` <1080, `wide`), with an agent-control banner
(phase, task id, target, current step), Stop / Take over / Refresh,
pending approvals (Approve / Deny), a redacted event log and screenshots as
artifacts. `SavvyBrowserBridge` implements the existing `BrowserBridge`
(`load`, `runStep`, `screenshot`, console log, `setAgentControl`, optional
`stop`) so the D11 browser panel uses Savvy when a client is supplied.

### Mobile

`mobile/www/computer/index.html` + `computer-view.js`: status, events,
approve/deny for pending approvals, screenshot list, and an honest offline
state with disabled controls when no bridge is connected.

## Tests

```bash
npx vitest run src/savvy src/cli/subcommands/__tests__/computer.test.ts \
  src/cli/slash/__tests__/computer.test.ts --config vitest.offline.config.ts
npx vitest run mobile/www/computer --config vitest.offline.config.ts
(cd desktop && npx vitest run src/features/computer --config vite.config.ts)
npx tsc --noEmit -p tsconfig.json
(cd desktop && npx tsc --noEmit -p tsconfig.json)
```
