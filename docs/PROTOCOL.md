# Protocol — desktop app-server contract

Status: **schema live; desktop RPC implemented locally**. The JSON Schema is
committed and `desktop/src/generated/app-server.ts` is generated from it
(2026-12-16), guarded byte-for-byte by `npm run protocol:check` in CI. All 95
methods the desktop calls are implemented by the app server: 38 Dirgha-local
methods in `app_server/server.py` (including the 9 `marketplace/*` methods in
`app_server/marketplace.py`) and the 70 methods that used to delegate to the
pinned upstream app-server dispatcher now live in `app_server/rpc/` over the
vendored core services (the server implements 108 methods in total, including
uncalled desktop additions and the `initialize`/`shutdown` lifecycle).
No called method is delegated or explicitly unsupported.

## What exists

| Artefact | Path | State |
|---|---|---|
| Schema (canonical, editable) | `protocol/app-server.schema.json` | **In-tree.** JSON Schema (draft-07) with `definitions` for `MethodParams`, `MethodResults`, `Notifications` plus every shared DTO. Recovered and committed with the schema regeneration. |
| Generator | `desktop/scripts/generate-protocol.mjs` | **Live.** Compiles the schema to `desktop/src/generated/app-server.ts` with `json-schema-to-typescript`; `--check` fails on byte drift |
| Generator dependency | `json-schema-to-typescript` (16.x) | Declared in `desktop/package.json` devDependencies |
| Desktop contract types | `desktop/src/generated/app-server.ts` | **Auto-generated** from the schema (`AUTO-GENERATED` banner). Consumed by `desktop/src/rpc/contracts.ts` (`MethodParams`, `MethodResults`, `Notifications`). Never hand-edit; edit the schema and regenerate |
| Local server | `app_server/server.py` | **In-tree.** `AppServer._dispatch` implements the 38 Dirgha-local methods (including the 9 `marketplace/*` methods bridged by `app_server/marketplace.py` and `savvy/task` via `app_server/savvy_tasks.py`) and routes the 70 `RUNTIME_METHODS` to `app_server/rpc/`; `initialize`/`shutdown` delegate to the pinned runtime when upstream is enabled |
| Marketplace bridge | `app_server/marketplace.py` | **In-tree.** Typed HTTP bridge to the Abundance service contract (`/api/v1/jobs`, `/api/v1/workers`, `/api/v1/disputes`, `/api/v1/wallet`, `/api/v1/receipts`, `/api/v1/reputation`). Never keeps a second ledger; unconfigured or unreachable service returns a typed error so the screens show an honest offline state |
| Local RPC handlers | `app_server/rpc/` | **In-tree.** `RpcHandlers` implements the 70 previously delegated methods (parameter validation, error mapping, view rendering) over the vendored core services; parity-tested against the pinned upstream dispatcher in `app_server/test_rpc_parity.py` |
| Pinned upstream runtime | `app_server/_upstream/` | **Vendored.** Pinned MIT runtime at commit `54f8a5d97aac1a9bd59ec8e3560adca80788cb9e`; provenance and local patches are recorded in `app_server/_upstream/PROVENANCE.json`. Its core services remain the state/execution engine; its app-server dispatcher no longer serves any called desktop method |
| Runtime bridge | `app_server/upstream.py` | **In-tree.** Owns one upstream application, an explicit per-instance `SessionStore`, the service host, and peer integration; routes the local and runtime-backed methods to `AppServer._dispatch` |
| Drift guards | `protocol:check` in the desktop CI job, `desktop/src/rpc/contract-inventory.test.ts`, and `app_server/inventory_methods.py --check` | **Live.** The first two guard schema/declared/called drift; the Python guard fails on missing, undeclared, or overlapping method dispositions |

## Runtime behavior

Production `AppServer.serve()` uses upstream `ServiceHost` and `RpcPeer`. The
peer owns newline framing, request admission, notification delivery, request
retry capabilities, timeouts, and stable JSON-RPC error data. The facade keeps
Dirgha's 4 MiB frame guard around that transport.

The upstream application database lives at `<state>/deepcode.sqlite3`. Sessions
live at `<state>/deepcode-home/sessions`; the bridge constructs that
`SessionStore` explicitly instead of using upstream's process-global default
cache. `DEEPCODE_HOME` is set before upstream imports and restored when the
runtime closes. Local methods retain their legacy pre-`initialize`
availability; the runtime-backed methods and lifecycle calls remain
handshake-gated.

`<state>` is resolved independently of the process working directory
(`app_server/state_dir.py`): `DIRGHA_STATE_DIR` when set; otherwise the parent
of `DIRGHA_ARTIFACT_DIR` when set (the legacy contract); otherwise
`<cwd>/.dirgha` for an existing source checkout that already has a writable
`.dirgha` directory and is not running from an AppImage; otherwise
`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state` on Linux
(`~/Library/Application Support/ai.dirgha.desktop/state` on macOS,
`%APPDATA%\ai.dirgha.desktop\state` on Windows). Artifacts default to
`<state>/artifacts` and plugin state to `<state>/plugins-state.json`.

The 70 runtime-backed methods (`app_server/rpc/handlers.py`) are the desktop
domains that used to delegate to the pinned upstream app-server dispatcher:
projects, settings, providers/models, presets, skills, hooks, MCP, diagnostics,
automations, threads, turns, workflows, approvals, events, files, git,
terminals, tests and dictation. Each handler validates its parameters with the
local `Params` helper, calls the vendored core service and renders the shared
view; application errors map to the same numeric code, stable `data.code`,
`retryable` flag and `details` as before. `app_server/test_rpc_parity.py` drives
the same requests through the local handlers and the pinned upstream dispatcher
on separate state directories and asserts identical results and errors.

These methods stay local so existing Dirgha proofs, artifact versioning,
plugin policy, checkpoints, and workflow behavior do not change:

- `artifact/list`, `artifact/read`
- `browser/proof/list`, `browser/proof/read`
- `plugins/list`, `plugins/add`, `plugins/set-enabled`, `plugins/remove`
- `checkpoint/list`, `checkpoint/read`, `checkpoint/restore`, `checkpoint/delete`
- `git/apply-hunk` (single-hunk review; uses upstream `git/diff`, `file/read`, `file/write`)
- `git/worktree/list` — read-only worktree listing for a workspace (path,
  branch, base branch, ahead/behind, dirty), including linked worktrees with
  no sessions. argv-only git with `safe_git_options`, timeouts, and typed
  errors; the workspace path must resolve to the repository root.
- `git/branch/list`, `git/branch/checkout` — local branch listing and switch,
  run with `safe_git` hardening; checkout requires a trusted workspace.
- `git/pull-request/list`, `git/pull-request/files` — pull requests and their
  changed files, read from the repository's GitHub `origin` remote. A missing
  remote or a refused read returns `available: false` (never fabricated data).
- `savvy/status`, `savvy/set-enabled` — read and write the CLI's
  `savvy.enabled` preference in `~/.dirgha/config.json` (the sidecar's
  isolated upstream home does not hold it). Detection is read-only; these two
  handlers never install, probe, or start Savvy.
- `savvy/setup` — the explicit one-step setup flow behind the Computer Use
  panel's Set up action. It validates `model` / `baseUrl` / `dryRun`, runs the
  Dirgha CLI's `dirgha computer setup --json` argv-only (bundled CLI beside a
  frozen sidecar, `DIRGHA_CLI_PATH`, PATH, or the repo's `bin/dirgha.mjs` via
  node), and returns the CLI's report: engine install, model profile, enable
  and smoke test, each with `pass` / `warn` / `fail` / `skipped` and a reason.
  Nothing runs until the user asks for it.
- `telemetry/consent/get`, `telemetry/consent/set` — persist a versioned
  machine-local telemetry consent record (default off; stale payload versions
  read as off). The app server never sends telemetry; the desktop owns any
  sender.
- `workflow/start`

The `editor` settings root (`editor.inlineCompletions` and `editor.nextEdit`,
both default off) is accepted and persisted by the local `settings/update`
handler with schema validation; unknown roots/fields are rejected.

With `enable_upstream=False`, the same server keeps its legacy local fallback:
the 70 `RUNTIME_METHODS` return the typed `-32004` unsupported error without
invoking the vendored runtime. This mode is for isolated local tests and tools.
Unknown methods return `-32601` in both modes.

## Commands

```bash
npm run protocol:generate   # regenerate desktop/src/generated/app-server.ts from protocol/app-server.schema.json
npm run protocol:check      # fail if the generated file is stale (also run in the desktop CI job)
npm --prefix desktop run typecheck
python app_server/inventory_methods.py
python app_server/inventory_methods.py --check
```

To change the contract: edit `protocol/app-server.schema.json`, run
`npm run protocol:generate`, and commit schema and regenerated file together.
There is no hand-maintenance path anymore; if `protocol:check` fails, regenerate.

## Inventory (measured 2026-12-27)

The executable source of truth is
[`app_server/inventory_methods.py`](../app_server/inventory_methods.py). Run it
from the repository root with Python 3.12.

The default command writes deterministic JSON to stdout. `--check` also writes
counts and gap lists to stderr. It exits 1 when a called method has no local,
upstream, or explicit-unsupported disposition; when any disposition is outside
the declared inventory; or when dispositions overlap.

| Set | Count |
|---|---:|
| `declared` | 138 |
| `called` | 95 |
| `implemented` | 108 |
| `upstream_delegated` | 0 |
| `explicitly_unsupported` | 0 |
| `called_not_implemented` | 0 |
| `declared_not_called` | 43 |
| `implemented_not_declared` | 2 |
| `upstream_not_declared` | 0 |
| `unsupported_not_declared` | 0 |
| `undeclared` | 0 |
| `overlaps` | 0 |

The full arrays are emitted by the script. `called` is exactly `declared`
minus `declared_not_called`. `called_not_implemented` means missing all three
dispositions. `undeclared` is the union of disposition methods outside the
quoted-key inventory, excluding the two lifecycle keys. `overlaps` contains any
method assigned to more than one disposition.

**Scope note:** the existing drift guard counts quoted top-level keys only.
`initialize` and `shutdown` are unquoted top-level keys in both generated
interfaces, so they are declared by the TypeScript contract but fall outside
the guard's 138-method quoted-key inventory. The script preserves that exact
guard scope and therefore reports those two lifecycle methods in
`implemented_not_declared`. Tests verify that both keys exist in both generated
interfaces; `--check` exempts exactly those two lifecycle keys from the
undeclared-disposition gate.

**implemented (108):** `approval/respond`, `artifact/list`, `artifact/read`,
`automation/create`, `automation/list`, `automation/remove`, `automation/run`,
`automation/runs`, `automation/update`, `browser/proof/list`,
`browser/proof/read`, `checkpoint/delete`, `checkpoint/list`,
`checkpoint/read`, `checkpoint/restore`, `diagnostics/read`,
`dictation/status`, `dictation/transcribe`, `directory/list`,
`editor/complete`, `event/replay`, `file/list`, `file/read`, `file/write`,
`gate/check`, `git/apply-hunk`, `git/branch/checkout`, `git/branch/list`,
`git/diff`, `git/discard`, `git/pull-request/files`, `git/pull-request/list`,
`git/status`, `git/worktree/list`, `hooks/list`, `initialize`, `mcp/list`,
`mcp/presets`, `mcp/probe`, `mcp/remove`, `mcp/set-enabled`, `mcp/upsert`,
`marketplace/command`, `marketplace/disputes`, `marketplace/job`,
`marketplace/jobs`, `marketplace/receipts`, `marketplace/reputation`,
`marketplace/status`, `marketplace/wallet`, `marketplace/workers`,
`model/list`, `plugins/add`, `plugins/list`, `plugins/remove`,
`plugins/set-enabled`, `preset/current`, `preset/list`, `preset/select`,
`project/add`, `project/list`, `project/update`, `provider/discover`,
`provider/list`, `provider/logout`, `provider/remove`, `provider/test`,
`provider/upsert`, `savvy/set-enabled`, `savvy/setup`, `savvy/status`,
`savvy/task`, `settings/read`,
`settings/update`, `shutdown`, `skill/read`, `skills/delete`, `skills/import`,
`skills/list`, `skills/set-enabled`, `telemetry/consent/get`,
`telemetry/consent/set`, `terminal/close`, `terminal/create`, `terminal/list`,
`terminal/read`, `terminal/resize`, `terminal/write`, `test/discover`,
`test/run`, `thread/archive`, `thread/delete`, `thread/fork`, `thread/list`,
`thread/model`, `thread/rename`, `thread/resume`, `thread/start`,
`turn/enqueue`, `turn/interrupt`, `turn/read`, `turn/retry`, `turn/start`,
`turn/steer`, `workflow/interrupt`, `workflow/respond`, `workflow/retry`,
`workflow/start`.

**upstream_delegated (0):** none. The 70 methods that used to delegate to the
pinned upstream app-server dispatcher are implemented in `app_server/rpc/`
(`RUNTIME_METHODS` in `app_server/server.py`).

**explicitly_unsupported (0):** none.

**called_not_implemented (0):** none.

**declared_not_called (43):** `browser/proof/list`, `browser/proof/read`,
`gate/check`, `git/branch/checkout`, `git/branch/list`,
`git/pull-request/files`, `git/pull-request/list`, `git/worktree/create`,
`git/worktree/list`, `git/worktree/remove`, `hooks/approve`,
`mcp/oauth/cancel`, `mcp/oauth/logout`, `mcp/oauth/start`, `mcp/preset/add`,
`model/reasoning`, `project/read`, `project/remove`, `provider/login/cancel`,
`provider/login/poll`, `provider/login/start`, `savvy/task`, `skills/reload`,
`telemetry/consent/get`, `telemetry/consent/set`, `thread/context/clear`,
`thread/context/compact`, `thread/execution/read`,
`thread/execution/update`, `thread/goal/checks/confirm`,
`thread/goal/checks/dismiss`, `thread/goal/clear`, `thread/goal/continue`,
`thread/goal/get`, `thread/goal/pause`, `thread/goal/resume`,
`thread/goal/set`, `thread/permission/update`, `thread/read`,
`turn/input/read`, `turn/list`, `workflow/list`, `workflow/read`.

**implemented_not_declared (2):** `initialize`, `shutdown` (see scope note).

**upstream_not_declared / unsupported_not_declared / undeclared / overlaps
(0 each):** none.

## Marketplace RPC (Phase 2)

The desktop Marketplace section is one top-level navigation entry with six
sub-views: Overview (workers and open requests), Jobs/Orders, Wallet, Receipts,
Disputes and Reputation. Every sub-view is also a deep link under
`#/marketplace/...`; the six top-level aliases (`#/wallet`, `#/jobs`,
`#/receipts`, `#/disputes`, `#/reputation`) resolve to the same sub-views. The
web build (`npm run build:web`) shares the same navigation and routes.

The app-server never keeps a second wallet ledger or order store. The nine
`marketplace/*` methods in `app_server/marketplace.py` forward to the Abundance
service contract and normalize the responses into the schema types:

| Method | Service call | Purpose |
|---|---|---|
| `marketplace/status` | `GET /api/v1/jobs?limit=1` | Connection, reachability, simulation flag and service version |
| `marketplace/wallet` | `GET /api/v1/wallet` | Balances, caps/mandates, approvals, activity, linked jobs, rail status |
| `marketplace/jobs` | `GET /api/v1/jobs` | Role-scoped order list with filters and pagination |
| `marketplace/job` | `GET /api/v1/jobs/{jobId}` | Terms, milestones, bids, activity, evidence, payments, dispute |
| `marketplace/workers` | `GET /api/v1/workers` (+ public jobs) | Worker directory and open requests |
| `marketplace/receipts` | `GET /api/v1/jobs/{jobId}/receipts` or `/api/v1/receipts` | Receipts with explicit `verified` / `legacy-unchecked` / `failed` status |
| `marketplace/disputes` | `GET /api/v1/disputes` | Scoped dispute cases |
| `marketplace/reputation` | `GET /api/v1/reputation` | Capability-specific outcome profiles |
| `marketplace/command` | `POST` to the §2.4 command route | Idempotent `fund`, `verify`, `release`, `dispute`, `refund`, `approve`, `reject`, `deliver`, `accept-bid`, `publish`, `cancel` |

Configuration is environment-only and never logged or placed in a URL:
`DIRGHA_MARKETPLACE_API_URL`, `DIRGHA_MARKETPLACE_API_TOKEN`,
`DIRGHA_MARKETPLACE_SIMULATION` and `DIRGHA_MARKETPLACE_TIMEOUT_SECONDS`
(1–30 s, default 8). Commands require `expectedRevision` and `idempotencyKey`;
the bridge sends the key as `Idempotency-Key` and maps HTTP status to stable
error codes: `MARKETPLACE_NOT_CONFIGURED`, `MARKETPLACE_UNREACHABLE`,
`MARKETPLACE_TIMEOUT`, `MARKETPLACE_DENIED`, `MARKETPLACE_CONFLICT`,
`MARKETPLACE_INVALID`, `MARKETPLACE_NOT_FOUND`, `MARKETPLACE_UNAVAILABLE` and
`MARKETPLACE_INVALID_RESPONSE`. A `202` response is reported as
`operationStatus: "pending"`; an absent operation status is `"unknown"`, never
a fabricated success. The desktop screens render loading, empty, error with
retry, offline/stale, denied and pending-operation states from these results
and never synthesize rows.

## Unsupported and error responses

A request for a method in `UNSUPPORTED_METHODS` returns a JSON-RPC error with
code `-32004` and this message shape:

```text
UNSUPPORTED_METHOD: <method> — not implemented by the desktop app-server
```

That set is empty in the production facade. The same response remains the
fallback for each `RUNTIME_METHODS` entry when `enable_upstream=False`; it
contains no result and exposes no request parameters, local paths, or session
details. Notifications remain silent. Unknown methods that are not declared in
any disposition return `-32601`; runtime-backed errors carry their stable
`data.code`, retryability, and correlation ID.

`inventory_methods.py --check` passing means every detected called method has a
disposition. It does not by itself prove platform support or native end-to-end
behavior. Windows terminals use the local ConPTY adapter; POSIX terminals use the
upstream PTY path. A packaged-installer ConPTY smoke remains a release gate.

Rule for contributors: when the declared, called, implemented, upstream, or
explicitly unsupported sets move, rerun the script and update the inventory
tests in the same change. The script's JSON is the measured coverage report;
the existing desktop test remains the declared/called drift guard.

## How the contract is maintained

1. **Edit the schema, then regenerate.** Small, reviewed changes to
   `protocol/app-server.schema.json`, followed by `npm run protocol:generate`,
   committed together. The generated file is never hand-edited.
2. **No invention.** Do not add declared methods speculatively; declare what a
   caller or the serving process actually uses.
3. **Choose one disposition.** A called method is local, upstream-delegated, or
   explicitly unsupported. Never mark it in two sets.
4. **Keep both guards green.** `npm run protocol:check` (CI desktop job) and
   `app_server/inventory_methods.py --check`; update the inventory tests when
   any disposition set moves.

## Remaining work

1. Exercise the complete desktop UI against the runtime-backed handlers on each
   supported platform and record native end-to-end evidence.
2. Retain the packaged Windows ConPTY smoke and native end-to-end flow in release
   CI.
3. Re-run the upstream integration suite and `app_server/test_rpc_parity.py`
   whenever the pinned commit or the recorded local patches change.
4. The vendored core services (`app_server/_upstream/core`) remain the engine
   for stateful domains; moving those services into Dirgha-owned code is the
   next parity step (tracked in `docs/architecture/RUST-CONVERSION.md`).

## Control-plane boundary (for contrast)

The control-plane HTTP API does not share this problem: its OpenAPI description
is built from the live route table
(`GET /api/v1/openapi.json`) and cannot drift from the served routes.
Desktop-to-control-plane calls go through
`desktop/src/features/controlplane/controlPlaneClient.ts` only.
