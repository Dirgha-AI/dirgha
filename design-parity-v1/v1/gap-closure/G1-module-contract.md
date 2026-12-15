# G1 — Stable module contract / conformance

Date: 2026-12-10  Machine: Windows host (worktree gap-L1-stack)  Tip: bb44c5e + this lane commit (see git log)  Branch: gap/L1-stack-2026-12-10
Lane: L1  Worker: Muse Ember via OpenRouter (subagent)  Verifier: same-model, not independent

## Preflight (mandatory, 02-ACCEPTANCE-EVIDENCE.md)

```text
$ node -p "require('./package.json').version + ' name=' + require('./package.json').name"
2.1.9 name=@dirgha/code
$ node bin/dirgha.mjs --version
@dirgha/code 2.1.9
```

CLI invoked only via repo-local `node bin/dirgha.mjs` / `node dist/cli/main.js`
from the lane worktree. The global `dirgha` on PATH (stale 1.33.24) was not used.

## Command

Acceptance matrix form is `npm test -- test/modules`; in this checkout the
module-contract suites live at `src/modules/__tests__` and
`src/stack/__tests__` (the matrix path predates the layout). Runs:

1. Targeted (ungated): `node_modules\.bin\vitest.cmd run src/stack src/modules src/cli/subcommands/__tests__/stack.test.ts src/cli/subcommands/__tests__/doctor-stack.test.ts src/cli/subcommands/__tests__/help-safety.test.ts --config vitest.offline.config.ts`
2. Full suite under turnstile lease: `npm run build` then `npm test`
   (`vitest run --dir src --config vitest.offline.config.ts`; bin tests run separately because the vitest exit code short-circuits `&&`)
3. `node --test ./bin/dirgha.test.mjs`

## Raw output

Targeted run (verbatim summary lines):

```text
 RUN  v5.1.2 D:/Programs/Capy/workspace/worktrees/gap-L1-stack

 Test Files  19 passed (19)
      Tests  271 passed (271)
   Start at  11:21:03
   Duration  286.23s (tests 53%, transform 39%, import 6%, setup 1%, worker 1%)
```

Full-suite tail (verbatim):

```text
 Γ¥» restrictFilePermissionsSync src/utils/fs.ts:796:3
 Γ¥» hardenExistingPrivateTargetSync src/utils/fs.ts:821:5

ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»ΓÄ»[15/15]ΓÄ»

      Tests  65 failed | 1916 passed | 37 skipped (2018)
   Start at  11:42:35
   Duration  1047.19s (tests 73%, import 14%, transform 11%, setup 2%, worker 1%)

    Isolate  162 workers spawned ┬╖ ~1.30s startup each (spawn + environment, per file)
             at least ~208.86s faster with isolate: false ΓÇö reuses workers across files instead of one per file

```

Bin tests (verbatim summary):

```text
ℹ tests 18
ℹ pass 18
ℹ fail 0
ℹ duration_ms 28308.2859
bin-test-exit=0
```

Lint on all changed files: eslint exit 0, no findings.
Build: `npm run build` exit 0 (tsc typecheck + postbuild over 462 JS files).

## Interpretation

The module-host conformance suites (src/modules: contracts, decisions,
evidence-canonical, module-host incl. missing/timeout/malformed refusal paths,
runtime) and the stack contract suites (src/stack: resolution incl. semver
ranges and refuseUnsigned, lockfile, Ed25519 artifact content verification,
lock signing, supervisor lifecycle, YAML subset, strict doctor) all pass.
New coverage added by this lane: semver ranges (caret/tilde/comparators/
wildcards/prerelease rule), range-to-exact lock pinning, multi-candidate
registries, REFUSE_UNSIGNED refusals at resolve/verify/up/doctor layers,
content-digest recomputation naming the mutated module, strict-doctor cases
(missing, incompatible, unsigned, unreachable control plane, stale policy),
`--profile solo`/discovery, and top-level `doctor --strict` stack checks.
Zero test failures fall in the changed scope (src/stack, src/modules, stack
and doctor CLI). A missing, malformed or incompatible module refuses
resolution/doctor by name instead of starting partially.

## Limitations

- Full-suite host failures (65) are environmental, traced in the log: Windows
  ACL `SetAccessControl` unauthorized operation in gateway audit-ledger,
  gateway-stabilization, url-guard-and-fs and keystore regression suites
  (TEMP volume WRITE_DAC; vitest.offline.config.ts documents the skip
  condition), plus one `Cannot find package 'marked'` (evidence suite via
  packages/control-plane sow.ts) because the shared junction node_modules
  (main checkout @ 9f28f03, v2.1.7) predates the 2.1.9 lockfile that adds
  `marked`. `marked` has no imports under src (grep: word-only matches),
  so build (tsc, exit 0) and the stack/module suites are unaffected. A
  verifier install from this lockfile (`npm ci`) removes that artifact.
  These 65 were not re-baselined on the pristine tip in this lane (cost);
  root causes are in the raw log excerpts above and in G2.
- Junction install validated by execution (271 targeted + build + 1916 full
  passes), not by lockfile hash equality (hashes differ: worktree
  1F4BC172… vs main checkout 690F2B1F…, version 2.1.9 vs 2.1.7; only dep delta
  is the `marked` addition above).
- Conformance here is the in-repo vitest suites; no external module was
  loaded. Timeout refusal is covered by the existing module-host suites.
- Not independently verified: verifier must re-run on the merged tip.
