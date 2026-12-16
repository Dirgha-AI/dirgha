# Protocol — desktop app-server contract

Status: **schema live; implementation gap contained** (ADR-0001). The JSON
Schema is committed and `desktop/src/generated/app-server.ts` is generated from
it (W95, 2026-12-16), guarded byte-for-byte by `npm run protocol:check` in CI.
The remaining known gap is implementation: 70 of the 80 methods the desktop
calls have no in-tree server implementation yet (see Inventory below). This page
records exactly what exists today so nobody has to reverse-engineer it from
session history.

## What exists

| Artefact | Path | State |
|---|---|---|
| Schema (canonical, editable) | `protocol/app-server.schema.json` | **In-tree.** JSON Schema (draft-07) with `definitions` for `MethodParams`, `MethodResults`, `Notifications` plus every shared DTO. Recovered and committed with W95 |
| Generator | `desktop/scripts/generate-protocol.mjs` | **Live.** Compiles the schema to `desktop/src/generated/app-server.ts` with `json-schema-to-typescript`; `--check` fails on byte drift |
| Generator dependency | `json-schema-to-typescript` (16.x) | Declared in `desktop/package.json` devDependencies |
| Desktop contract types | `desktop/src/generated/app-server.ts` | **Auto-generated** from the schema (`AUTO-GENERATED` banner). Consumed by `desktop/src/rpc/contracts.ts` (`MethodParams`, `MethodResults`, `Notifications`). Never hand-edit; edit the schema and regenerate |
| Server implementation | `app_server/server.py` | **In-tree.** `AppServer._dispatch` directly implements 15 methods; `app_server/__init__.py` exports `AppServer` |
| Drift guards | `protocol:check` in the desktop CI job, plus `desktop/src/rpc/contract-inventory.test.ts` | **Live.** `protocol:check` fails if the generated file drifts from the schema; the inventory test fails if the declared/called method sets change, until the lists are deliberately updated |

## Commands

```bash
npm run protocol:generate   # regenerate desktop/src/generated/app-server.ts from protocol/app-server.schema.json
npm run protocol:check      # fail if the generated file is stale (also run in the desktop CI job)
npm --prefix desktop run typecheck
```

To change the contract: edit `protocol/app-server.schema.json`, run
`npm run protocol:generate`, and commit schema and regenerated file together.
There is no hand-maintenance path anymore; if `protocol:check` fails, regenerate.

## Inventory (measured 2026-12-16 after W-70/W-71; re-verified with the W95 regeneration)

Counts below are unchanged by schema recovery — regeneration did not add or
remove declared methods.

The executable source of truth is
[`app_server/inventory_methods.py`](../app_server/inventory_methods.py). Run it
from the repository root with Python 3.12:

```bash
python app_server/inventory_methods.py
python app_server/inventory_methods.py --check
```

The default command writes deterministic JSON to stdout. `--check` also writes
counts and the two gate gap lists to stderr, and exits 1 when any called method
is unimplemented or any implemented method is outside the declared inventory.

| Set | Count |
|---|---:|
| `declared` | 115 |
| `called` | 80 |
| `implemented` | 15 |
| `declared_not_called` | 35 |
| `called_not_implemented` | 70 |
| `implemented_not_declared` | 2 |

The full `declared` and `called` arrays are emitted by the script. `called` is
exactly `declared` minus `declared_not_called`.

**Scope note:** the existing drift guard counts quoted top-level keys only.
`initialize` and `shutdown` are unquoted top-level keys in both generated
interfaces, so they are declared by the TypeScript contract but fall outside
the guard's 115-method quoted-key inventory. The script preserves that exact
guard scope and therefore reports those two lifecycle methods in
`implemented_not_declared`.

**implemented (15):** `artifact/list`, `artifact/read`,
`browser/proof/list`, `browser/proof/read`, `checkpoint/delete`,
`checkpoint/list`, `checkpoint/read`, `checkpoint/restore`, `initialize`,
`plugins/add`, `plugins/list`, `plugins/remove`, `plugins/set-enabled`,
`shutdown`, `workflow/start`.

**declared_not_called (35):** `artifact/list`, `browser/proof/list`,
`browser/proof/read`, `git/worktree/create`, `git/worktree/remove`,
`hooks/approve`, `mcp/oauth/cancel`, `mcp/oauth/logout`, `mcp/oauth/start`,
`mcp/preset/add`, `model/reasoning`, `project/read`, `project/remove`,
`provider/login/cancel`, `provider/login/poll`, `provider/login/start`,
`skills/reload`, `thread/context/clear`, `thread/context/compact`,
`thread/execution/read`, `thread/execution/update`,
`thread/goal/checks/confirm`, `thread/goal/checks/dismiss`,
`thread/goal/clear`, `thread/goal/continue`, `thread/goal/get`,
`thread/goal/pause`, `thread/goal/resume`, `thread/goal/set`,
`thread/permission/update`, `thread/read`, `turn/input/read`,
`turn/list`, `workflow/list`, `workflow/read`.

**called_not_implemented (70):** `approval/respond`, `automation/create`,
`automation/list`, `automation/remove`, `automation/run`, `automation/runs`,
`automation/update`, `diagnostics/read`, `dictation/status`,
`dictation/transcribe`, `directory/list`, `event/replay`, `file/list`,
`file/read`, `file/write`, `git/diff`, `git/discard`, `git/status`,
`hooks/list`, `mcp/list`, `mcp/presets`, `mcp/probe`, `mcp/remove`,
`mcp/set-enabled`, `mcp/upsert`, `model/list`, `preset/current`,
`preset/list`, `preset/select`, `project/add`, `project/list`,
`project/update`, `provider/discover`, `provider/list`, `provider/logout`,
`provider/remove`, `provider/test`, `provider/upsert`, `settings/read`,
`settings/update`, `skill/read`, `skills/delete`, `skills/import`,
`skills/list`, `skills/set-enabled`, `terminal/close`, `terminal/create`,
`terminal/list`, `terminal/read`, `terminal/resize`, `terminal/write`,
`test/discover`, `test/run`, `thread/archive`, `thread/delete`,
`thread/fork`, `thread/list`, `thread/model`, `thread/rename`,
`thread/resume`, `thread/start`, `turn/enqueue`, `turn/interrupt`,
`turn/read`, `turn/retry`, `turn/start`, `turn/steer`,
`workflow/interrupt`, `workflow/respond`, `workflow/retry`.

**implemented_not_declared (2):** `initialize`, `shutdown` (see scope note).

The app-server source **exists** at `app_server/server.py` and implements 15
methods through direct `_dispatch` comparisons. Schema regeneration (**W95**)
is **done**: the schema is committed at `protocol/app-server.schema.json` and
byte-stable under `npm run protocol:check`. The **remaining gap is server
implementation only**: 70 methods the desktop calls (listed under
`called_not_implemented` below) have no in-tree implementation yet. Until they
land, `inventory_methods.py --check` exits 1 by design; methods with no
implementation must return explicit `unsupported` results — never fake data
(ADR-0001).

Rule for contributors: when the declared, called, or implemented sets move,
rerun the script and update the inventory test lists in the same change. The
script's JSON is the measured coverage report; the existing desktop test
remains the drift guard until schema regeneration lands.

## How the contract is maintained

1. **Edit the schema, then regenerate.** Small, reviewed changes to
   `protocol/app-server.schema.json`, followed by `npm run protocol:generate`,
   committed together. The generated file is never hand-edited.
2. **No invention.** Do not add declared methods speculatively; declare
   what a caller or the serving process actually uses.
3. **Label the remainder.** Methods with no in-tree server implementation
   stay labelled via `docs/KNOWN-LIMITS.md` — never fake data (ADR-0001).
4. **Keep both guards green.** `npm run protocol:check` (CI desktop job) and
   the inventory test; rerun `app_server/inventory_methods.py` and update the
   inventory lists when the declared/called/implemented sets move.

## Remaining work (in order)

1. **Implement the 70 called-but-unimplemented methods** in
   `app_server/server.py` (the `called_not_implemented` list below), each with
   an explicit `unsupported` result until real behaviour lands — never fake
   data (ADR-0001).
2. **Shrink the gap lists**: rerun `inventory_methods.py` as methods land and
   update the counts above plus the inventory test lists in the same change,
   feeding `docs/KNOWN-LIMITS.md`.

## Control-plane boundary (for contrast)

The control-plane HTTP API does not share this problem: its OpenAPI
description is built from the live route table
(`GET /api/v1/openapi.json`) and cannot drift from the served routes.
Desktop-to-control-plane calls go through
`desktop/src/features/controlplane/controlPlaneClient.ts` only.
