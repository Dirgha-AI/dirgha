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
| Server implementation | — | Not in this tree. `docs/KNOWN-LIMITS.md` records the sampled coverage honestly; see ADR-0001 |
| Drift guard | `desktop/src/rpc/contract-inventory.test.ts` | **Live.** Fails if the declared method set changes, or if the UI starts calling a previously uncalled method, until the inventory lists are updated deliberately |

## Inventory (measured 2026-12-16)

From the generated types and a literal scan of non-test desktop sources:

- **109 methods declared** in both `MethodParams` and `MethodResults`
  (`RpcMethod` = their intersection, also 109).
- **76 methods called** from non-test desktop sources (generated types
  excluded from the scan).
- **33 declared but never called**: `artifact/list`, `git/worktree/create`,
  `git/worktree/remove`, `hooks/approve`, `mcp/oauth/cancel`,
  `mcp/oauth/logout`, `mcp/oauth/start`, `mcp/preset/add`,
  `model/reasoning`, `project/read`, `project/remove`,
  `provider/login/cancel`, `provider/login/poll`, `provider/login/start`,
  `skills/reload`, `thread/context/clear`, `thread/context/compact`,
  `thread/execution/read`, `thread/execution/update`,
  `thread/goal/checks/confirm`, `thread/goal/checks/dismiss`,
  `thread/goal/clear`, `thread/goal/continue`, `thread/goal/get`,
  `thread/goal/pause`, `thread/goal/resume`, `thread/goal/set`,
  `thread/permission/update`, `thread/read`, `turn/input/read`,
  `turn/list`, `workflow/list`, `workflow/read`.

Rule for contributors: a new RPC call in the UI that consumes one of the 33
(or a new declared method) must update the inventory test lists in the same
change — that is the review moment where "who implements this?" gets asked.

## How the contract is maintained until recovery

1. **Hand-edit deliberately.** Small, reviewed changes to the generated
   file, with the inventory test updated in the same commit when the
   declared/called sets move.
2. **No invention.** Do not add declared methods speculatively; declare
   what a caller or the serving process actually uses.
3. **Label the remainder.** Methods with no in-tree server implementation
   stay labelled via `docs/KNOWN-LIMITS.md` — never fake data (ADR-0001).

## Recovery plan (in order, unchanged in substance)

1. **Server source lands in-tree** (or an authoritative method inventory is
   exported from the serving process): enumerate implemented methods.
2. **Declare the generator**: add `json-schema-to-typescript` to desktop
   devDependencies; reconstruct JSON Schema starting from the 76 called
   methods and their shared DTOs.
3. **Regenerate and diff** against the hand-maintained types; intentional
   differences land as one commit with the schema and restored banner.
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
