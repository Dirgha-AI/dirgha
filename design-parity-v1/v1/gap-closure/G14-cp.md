# G14 — Control Plane stack health, audit export, desktop evidence projection (lane L6)

Status: DRAFT evidence from the implementing lane. **Not self-verified** — an
independent verifier must re-run the acceptance commands on the merged tip.

## Preflight (repo-local bin only; PATH `dirgha` is stale 1.33.24 and was not used)

```text
$ node --version
v24.12.0
$ node bin/dirgha.mjs --version        # repo-local bin, worktree root
@dirgha/code 2.1.9
package.json version: 2.1.9
base (after rebase): 245ae27af8302bcad038c50083ec51cfdea87bd7
branch: gap/L6-cp-desktop-2026-12-10
```

## What shipped

### 1. `GET /api/v1/stack/health` (workspace-role auth, viewer minimum)

Projection of the same `dirgha.stack-lock/1` document the CLI stack commands
resolve and verify (L1 contracts consumed, not redesigned: `src/stack/types.ts`
`StackLockfile` at integ tip — `modules[].artifact.digest`,
`modules[].source.commit`, `policy.{pack,mode,digest}`, `evidence.{receipt,export}`,
`controlPlane.enabled`, `services`).

- Module name/version/apiVersion/artifactDigest/sourceCommit per lock entry.
- Policy pack/mode/digest; a missing digest is `null` **plus** a named entry in
  `unknowns`, never a guess.
- Receipt/bundle/checkpoint schema versions from the CP verifier constants.
- Per-service readiness is always `"unknown"` (the control plane does not
  supervise stack services); only the declared health target is surfaced.
- No lock configured / unreadable / unsupported schema → `stack: null`,
  `status: "unknown"`, reason in `unknowns`. HTTP 200 with explicit unknowns,
  never fabricated state.
- Config: `DIRGHA_STACK_LOCK_PATH` → `AppConfig.stackLockPath` (optional).

### 2. Audit export / checkpoint truncation semantics

Existing endpoints verified sufficient; no new endpoint added:

- `GET /api/v1/evidence/bundles` — workspace-scoped list (viewer).
- `GET /api/v1/evidence/bundles/:id?workspaceId=` — canonical stored document
  verbatim, signed checkpoint included, so an auditor can re-verify truncation
  offline. Cross-workspace id → 404.
- `POST /api/v1/evidence/bundles/verify` + ingest now enforce checkpoint
  semantics mirroring the root verifier (`src/evidence/checkpoint.ts`):
  signature/shape failures first, then a `truncated:` error naming the covered
  count, then head/chain digest mismatches over the covered prefix. A bundle
  longer than the checkpoint is not an error. Empty-prefix digests match root
  (`sha256("")` head). Truncated or tampered-checkpoint bundles are rejected
  at ingest (422) before persistence.

### 3. Desktop projection (client + hooks; no invented RPC, no fake data)

Against the real control-plane HTTP surface only (no app_server methods added):

- `ControlPlaneClient.evidenceBundles / evidenceBundle / stackHealth` with
  contract parsers (`asEvidenceBundleSummary/Detail`, `asStackHealth`) that
  refuse malformed responses instead of rendering half-known state.
- Hooks: `useEvidenceBundles` (reloads on `evidence.ingested`),
  `useEvidenceBundle`, `useStackHealth`. Failed loads surface a named
  `ControlPlaneError`; `stack: null` + `unknowns` is held as an explicit
  unknown for the UI to label.

**Honest limitation:** no new desktop *panel/page* was wired into
`ControlPlanePage` in this lane — the client, contract, and hooks are shipped
with tests; rendering them is follow-up UI work. Nothing renders invented
module state in the meantime because the surface is not yet mounted.

## Commands and raw results (this worktree, Windows, 10 Dec 2026)

Heavy steps ran under the turnstile (`factory/turnstile.ps1 -Owner gap-L6`,
acquired → released); targeted single-file tests ungated per brief.

```text
$ npm ci --ignore-scripts --no-audit --no-fund        (root, under turnstile)
added 374 packages in 5m        EXIT=0
$ npm ci --ignore-scripts --no-audit --no-fund        (desktop/, under turnstile)
added 163 packages in 2m        EXIT=0

$ node --test packages/control-plane/test/stack-health.test.ts \
              packages/control-plane/test/evidence.test.ts
tests 15  pass 15  fail 0       EXIT=0
(includes: lockfile projection verbatim + unknowns; no-lock unknowns;
 unreadable/unsupported lock unknowns; 401 anonymous / 400 missing workspace /
 403 cross-tenant on stack health; checkpoint ingest+readback; truncated
 rejected and named; tampered checkpoint rejected)

$ node --test packages/control-plane/test/route-coverage.test.ts \
              packages/control-plane/test/tenant-isolation.test.ts
tests 9  pass 9  fail 0         EXIT=0
(route-coverage green: new GET /api/v1/stack/health is exercised by
 stack-health.test.ts)

$ node node_modules/typescript/bin/tsc -p packages/control-plane/tsconfig.json --noEmit
EXIT=0

$ npm run test:control-plane    (full suite, under turnstile)
EXIT=1 — one failure, environmental and pre-existing:
  scans.test.ts: ENOENT D:\Projects\Public\release\suite-launch-2026-11-28\
    dirgha-web\public\samples\sample-bom.cdx.json (absolute path outside the
    repo; absent on this host; scans.test.ts untouched by L6)

$ node --test <all CP tests except scans.test.ts>     (under turnstile)
tests 483  pass 468  fail 1  skipped 14   duration ~864s   EXIT=1
  sole failure: chat-stream.test.ts "a stalled Ollama preflight does not hold
  the first token" — timing assertion (waited 4253ms) under full-suite load;
  chat-stream.test.ts untouched by L6.

$ node --test packages/control-plane/test/chat-stream.test.ts   (isolation)
tests 6  pass 6  fail 0         EXIT=0

$ npm run typecheck             (desktop/)
EXIT=0

$ npx vitest run src/features/controlplane/controlPlaneClient.test.ts \
                 src/features/controlplane/useControlPlane.test.tsx  (desktop/)
Test Files 2 passed (2)   Tests 24 passed (24)   EXIT=0
(new: evidence list/detail parsing, malformed-detail refusal, stack-health
 null-stack unknowns, lockfile projection, hook loading/error/event states)
```

## Rebase notes

Branch had no commits; base moved `009f234` → `245ae27` (integ tip incl. L1
stack contracts, L2 checkpoints, L7fix, L10 demo). Integ tip touched none of
the WIP files (`git diff --stat HEAD 245ae27 -- packages/control-plane
desktop/src/features/controlplane src/evidence` was empty), so the preserved
WIP replayed with zero conflicts. Resolutions: none required. One deliberate
keep: CP-local checkpoint verifier constants (`BUNDLE_SCHEMA` etc. now
exported from `packages/control-plane/src/evidence/verify.ts`) mirror root
`src/evidence/checkpoint.ts` semantics exactly rather than importing across
the package boundary.

## Claims check (03-CUSTOMER-PROTECTION.md)

- Supported by tests above: cross-tenant stack-health read is 403; evidence
  bundle reads are workspace-isolated (404 cross-workspace); a tampered or
  truncated bundle fails verification and names the failure.
- Not claimed: service readiness/liveness of stack services (always
  `unknown` here); desktop UI mounting (client/hooks only); "enterprise
  ready" / multi-tenant hardening beyond the isolation tests named above.

## Not verified by this lane

- Verifier re-run on merged integ tip (per program process).
- Linux suite (runs on dirgha-server, out of lane scope).
- Desktop full test suite and `vite build` (targeted feature tests + tsc only).
