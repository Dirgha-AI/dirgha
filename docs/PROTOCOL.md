# Protocol — desktop app-server contract

Status: **schema live; implementation gap contained**. The JSON Schema is
committed and `desktop/src/generated/app-server.ts` is generated from it
(2026-12-16), guarded byte-for-byte by `npm run protocol:check` in CI. Of the
80 methods the desktop calls, 15 have in-tree server implementations and 70
return an explicit typed unsupported error (see Inventory below). This page
records exactly what exists today so nobody has to reverse-engineer it from
session history.

## What exists

| Artefact | Path | State |
|---|---|---|
| Schema (canonical, editable) | `protocol/app-server.schema.json` | **In-tree.** JSON Schema (draft-07) with `definitions` for `MethodParams`, `MethodResults`, `Notifications` plus every shared DTO. Recovered and committed with the schema regeneration. |
| Generator | `desktop/scripts/generate-protocol.mjs` | **Live.** Compiles the schema to `desktop/src/generated/app-server.ts` with `json-schema-to-typescript`; `--check` fails on byte drift |
| Generator dependency | `json-schema-to-typescript` (16.x) | Declared in `desktop/package.json` devDependencies |
| Desktop contract types | `desktop/src/generated/app-server.ts` | **Auto-generated** from the schema (`AUTO-GENERATED` banner). Consumed by `desktop/src/rpc/contracts.ts` (`MethodParams`, `MethodResults`, `Notifications`). Never hand-edit; edit the schema and regenerate |
| Server implementation | `app_server/server.py` | **In-tree.** `AppServer._dispatch` directly implements 15 methods and explicitly rejects 70 called-but-unimplemented methods with `-32004`; `app_server/__init__.py` exports `AppServer` |
| Drift guards | `protocol:check` in the desktop CI job, plus `desktop/src/rpc/contract-inventory.test.ts` | **Live.** `protocol:check` fails if the generated file drifts from the schema; the inventory test fails if the declared/called method sets change, until the lists are deliberately updated |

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

## Inventory (measured 2026-12-17)

The executable source of truth is
[`app_server/inventory_methods.py`](../app_server/inventory_methods.py). Run it
from the repository root with Python 3.12.

The default command writes deterministic JSON to stdout. `--check` also writes
counts and gap lists to stderr. It exits 1 when a called method is neither
implemented nor explicitly unsupported, when an unsupported method is outside
the declared inventory, when an implemented method is undeclared apart from
the documented lifecycle scope exception, or when a method is marked both
implemented and explicitly unsupported.

| Set | Count |
|---|---:|
| `declared` | 115 |
| `called` | 80 |
| `implemented` | 15 |
| `explicitly_unsupported` | 70 |
| `called_not_implemented` | 0 |
| `declared_not_called` | 35 |
| `implemented_not_declared` | 2 |
| `unsupported_not_declared` | 0 |

The full arrays are emitted by the script. `called` is exactly `declared`
minus `declared_not_called`. `called_not_implemented` means missing both an
implementation and an explicit unsupported declaration.

**Scope note:** the existing drift guard counts quoted top-level keys only.
`initialize` and `shutdown` are unquoted top-level keys in both generated
interfaces, so they are declared by the TypeScript contract but fall outside
the guard's 115-method quoted-key inventory. The script preserves that exact
guard scope and therefore reports those two lifecycle methods in
`implemented_not_declared`. Tests verify that both keys exist in both generated
interfaces; `--check` exempts exactly those two lifecycle keys from the
undeclared-implementation gate.

**implemented (15):** `artifact/list`, `artifact/read`,
`browser/proof/list`, `browser/proof/read`, `checkpoint/delete`,
`checkpoint/list`, `checkpoint/read`, `checkpoint/restore`, `initialize`,
`plugins/add`, `plugins/list`, `plugins/remove`, `plugins/set-enabled`,
`shutdown`, `workflow/start`.

**explicitly_unsupported (70):** `approval/respond`, `automation/create`,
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

**called_not_implemented (0):** none.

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

**implemented_not_declared (2):** `initialize`, `shutdown` (see scope note).

**unsupported_not_declared (0):** none.

## Unsupported method responses

A request for a method in `UNSUPPORTED_METHODS` returns a JSON-RPC error with
code `-32004` and this message shape:

```text
UNSUPPORTED_METHOD: <method> — not implemented by the desktop app-server
```

The response contains no result and exposes no request parameters, local paths,
or session details. Dispatch does not call the artifact store, plugin catalog,
workflow runner, or kernel for these methods. Notifications remain silent.
Unknown methods that are not explicitly declared unsupported continue to
return `-32601`.

The app-server source **exists** at `app_server/server.py`. Schema regeneration
is **done**: the schema is committed at `protocol/app-server.schema.json` and
byte-stable under `npm run protocol:check`. The **remaining gap is real server
implementation**: 70 methods the desktop calls return `-32004` until their
behaviour lands. `inventory_methods.py --check` passes because every called
method has an explicit disposition; that is gap containment, not desktop
support graduation.

Rule for contributors: when the declared, called, implemented, or explicitly
unsupported sets move, rerun the script and update the inventory tests in the
same change. The script's JSON is the measured coverage report; the existing
desktop test remains the declared/called drift guard.

## How the contract is maintained

1. **Edit the schema, then regenerate.** Small, reviewed changes to
   `protocol/app-server.schema.json`, followed by `npm run protocol:generate`,
   committed together. The generated file is never hand-edited.
2. **No invention.** Do not add declared methods speculatively; declare what a
   caller or the serving process actually uses.
3. **Label the remainder.** Called methods with no in-tree server implementation
   stay in `UNSUPPORTED_METHODS` and `docs/KNOWN-LIMITS.md` — never fake data.
4. **Keep both guards green.** `npm run protocol:check` (CI desktop job) and the
   inventory test; rerun `app_server/inventory_methods.py` and update the
   inventory lists when the declared/called/implemented/unsupported sets move.

## Remaining work (in order)

1. **Implement the 70 explicitly unsupported methods** in
   `app_server/server.py`, removing each method from `UNSUPPORTED_METHODS` only
   when real behaviour lands — never fake data.
2. **Shrink the gap lists:** rerun `inventory_methods.py` as methods land and
   update the counts above plus the inventory tests in the same change, feeding
   `docs/KNOWN-LIMITS.md`.

## Control-plane boundary (for contrast)

The control-plane HTTP API does not share this problem: its OpenAPI description
is built from the live route table
(`GET /api/v1/openapi.json`) and cannot drift from the served routes.
Desktop-to-control-plane calls go through
`desktop/src/features/controlplane/controlPlaneClient.ts` only.
