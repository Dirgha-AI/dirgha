# Protocol — desktop app-server contract

Status: **known gap, contained** (ADR-0001). This page records exactly what
exists today so nobody has to reverse-engineer it from session history.

## What exists

| Artefact | Path | State |
|---|---|---|
| Desktop contract types | `desktop/src/generated/app-server.ts` | Committed, consumed by `desktop/src/rpc/contracts.ts` (`MethodParams`, `MethodResults`, `Notifications`). **Hand-maintained** since 2026-12-16 (banner corrected); the file name is historical |
| Schema | `protocol/app-server.schema.json` | **Missing.** Never committed (verified against full git history and both Linux machines on 2026-12-16) |
| Generator | `desktop/scripts/generate-protocol.mjs` | **Removed** 2026-12-16 — it referenced the missing schema and an undeclared dependency, so it could only mislead |
| Generator dependency | `json-schema-to-typescript` | Not declared anywhere; declare it only when a schema exists to feed it |
| Server implementation | `app_server/server.py` | **In-tree.** `AppServer._dispatch` directly implements 15 methods; `app_server/__init__.py` exports `AppServer`. Schema recovery is unblocked |
| Drift guard | `desktop/src/rpc/contract-inventory.test.ts` | **Live.** Fails if the declared method set changes, or if the UI starts calling a previously uncalled method, until the inventory lists are updated deliberately |

## Inventory (measured 2026-12-16 after W-70/W-71)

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
methods through direct `_dispatch` comparisons. Schema recovery is unblocked.
Full schema regeneration is **W95**, not this inventory lane.

Rule for contributors: when the declared, called, or implemented sets move,
rerun the script and update the inventory test lists in the same change. The
script's JSON is the measured coverage report; the existing desktop test
remains the drift guard until schema regeneration lands.

## How the contract is maintained until recovery

1. **Hand-edit deliberately.** Small, reviewed changes to the generated
   file, with the inventory test updated in the same commit when the
   declared/called sets move.
2. **No invention.** Do not add declared methods speculatively; declare
   what a caller or the serving process actually uses.
3. **Label the remainder.** Methods with no in-tree server implementation
   stay labelled via `docs/KNOWN-LIMITS.md` — never fake data (ADR-0001).

## Recovery plan (in order, unchanged in substance)

1. **Enumerate implemented methods (done).** The in-tree source at
   `app_server/server.py` is parsed by `app_server/inventory_methods.py`; its
   `_dispatch` currently implements 15 methods.
2. **Declare the generator**: add `json-schema-to-typescript` to desktop
   devDependencies; reconstruct JSON Schema starting from the 80 called
   methods and their shared DTOs.
3. **Regenerate and diff (W95)** against the hand-maintained types;
   intentional differences land as one commit with the schema and restored
   banner. Full regeneration is outside this inventory lane.
4. **Replace the inventory guard** with `generate --check` in CI (desktop
   job) once regeneration is byte-stable; keep the called/uncalled
   inventory as the coverage report feeding `docs/KNOWN-LIMITS.md`.
5. **Label the remainder**: methods with no implementation get an explicit
   `unsupported` result — never fake data.

## Control-plane boundary (for contrast)

The control-plane HTTP API does not share this problem: its OpenAPI
description is built from the live route table
(`GET /api/v1/openapi.json`) and cannot drift from the served routes.
Desktop-to-control-plane calls go through
`desktop/src/features/controlplane/controlPlaneClient.ts` only.
