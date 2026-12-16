# Protocol — desktop app-server contract

Status: **known gap, tracked** (ADR-0001). This page records exactly what
exists today so nobody has to reverse-engineer it from session history.

## What exists

| Artefact | Path | State |
|---|---|---|
| Generated desktop types | `desktop/src/generated/app-server.ts` | Committed, consumed by `desktop/src/rpc/contracts.ts` (`MethodParams`, `MethodResults`, `Notifications`) |
| Generator | `desktop/scripts/generate-protocol.mjs` | Reads `protocol/app-server.schema.json`, supports `--check` for drift |
| Schema | `protocol/app-server.schema.json` | **Missing from the repository.** Never committed (verified against full git history and both Linux machines on 2026-12-16) |
| Generator dependency | `json-schema-to-typescript` | **Not declared** in root or desktop `package.json`, not installed |
| Server implementation | — | Not in this tree. `docs/KNOWN-LIMITS.md` records the sampled coverage honestly; see ADR-0001 |

Consequences today:

- The generated `.ts` file is the de-facto source of truth. It must be
  treated as hand-maintained until recovery lands: edit it deliberately,
  in small reviewed changes, and never claim it was regenerated.
- `generate-protocol.mjs --check` cannot run, so contract drift is
  invisible to CI. The desktop CI job (`ci.yml`) therefore gates
  typecheck/tests/build, not protocol drift.
- The control-plane HTTP API does not share this problem: its OpenAPI
  description is built from the live route table
  (`GET /api/v1/openapi.json`, ADR-0001 companion work).

## Recovery plan (in order)

1. **Declare the generator**: add `json-schema-to-typescript` to desktop
   devDependencies and confirm it can reproduce the current generated
   file from a candidate schema on a scratch branch.
2. **Reconstruct the schema from the server that actually ships**:
   inventory the implemented RPC methods from the serving process (not
   from the generated types), write JSON Schema for those methods first.
3. **Regenerate and diff**: `node desktop/scripts/generate-protocol.mjs`
   output must be reviewed line-by-line against the committed types;
   intentional differences land as one commit with the schema.
4. **Wire the drift check**: `generate-protocol.mjs --check` in CI
   (desktop job, Linux + Windows) once regeneration is byte-stable.
5. **Label the remainder**: methods in the generated types with no
   server implementation get an explicit `unsupported` result and a
   generated coverage list feeding `docs/KNOWN-LIMITS.md` — never fake
   data (ADR-0001).

Until step 3 lands, treat any proposal that edits
`desktop/src/generated/app-server.ts` as a protocol change requiring
the same review rigour as a schema change, and record it in the PR.
