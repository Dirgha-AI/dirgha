# publish.yml run-history diagnosis (T-216)

**Date:** 2026-12-03
**Scope:** audit only. No tag was created, moved or pushed; no release was triggered.
**Workflow:** `.github/workflows/publish.yml`, `on: push: tags: ["v2.*"]`.

## Verdict

The multi-job workflow **has now succeeded exactly once**: run
[46873434819](https://github.com/Dirgha-AI/dirgha/actions/runs/46873434819)
at `8875aed` for `v2.0.4`, 2026-12-02T11:39:59Z, 5m04s. All seven jobs passed,
including `Build Rust Kernel (macos-arm64)` and `Publish @dirgha/code to npm`.
`@dirgha/code@2.0.4` is the current `latest` on npm and the GitHub Release
exists. The earlier statement that the workflow "has never succeeded" was true
when T-216 was written and is no longer true. Nothing here changes that state.

Before that run, every multi-job attempt failed. The failures were not one bug;
they were five independent environment/assumption faults, each fixed in a
separate commit. The `macos-arm64` job produced no log at all until `ddb4d91`
because it was cancelled before receiving a runner.

## Run history

| Run | Tag / head | Result | Job that died | Failing step | Cause | Fix |
|---|---|---|---|---|---|---|
| 44741185886 | `v2.0.0` / `47b6f9b` | success, 1m49s | — | — | **Single-job** workflow (`publish`). No matrix, no release gate. | — |
| 44976529701 | `v2.0.1` / `d173c43` | failure, 1m35s | `Publish @dirgha/code to npm` | `npx vitest run --dir src` | `src/__tests__/regression.test.ts` → "YOLO mode bypasses approval for shell tool": `expected true to be false`. An older workflow version ran the npm job directly, so one flaky test blocked the release. `macos-arm64` was also cancelled (retired `macos-14`). | Later workflow gating + test fixes |
| 46157223419 | `v2.0.3` / `aee7145` | failure, 1m07s | SBOM, all three Rust legs; macOS cancelled | SBOM generation; `cargo test --workspace` | `npm sbom` walked `node_modules`, but the SBOM job never ran `npm ci`; Rust legs hit environment-dependent ACL/hostd tests. | `09fd50d` (SBOM), later Rust fixes |
| 46159040232 | `v2.0.3` / `d173c43`-lineage | failure, 1m32s | SBOM, linux/windows Rust; macOS cancelled | same | SBOM `ESBOMPROBLEMS` (`missing: ink@^7.0.2 …`); `arniko-audit` system-directory test on Linux; Windows private-path owner test. | `09fd50d`, later |
| 46870010306 | `v2.0.4` / `ddb4d91` | failure, 1m40s | SBOM, windows Rust, macOS Rust | SBOM generation; Rust tests | SBOM still `ESBOMPROBLEMS`; Windows ACL owner assertion; macOS symlink test rejected a `/var → /private/var` path before the scenario under test. | `1f44a40` (macOS + Windows test faults) |
| 46871869976 | `v2.0.4` / `1f44a40` | failure, 1m35s | windows-x64 | `Run Rust workspace test suite` | `lokahi-gate`: `windows_audit_acl_sets_current_user_as_owner` asserted `runneradmin`'s SID; an elevated token stamps `BUILTIN\Administrators`. | `fe51cb2` first, then `8875aed` |
| 46872388212 | `v2.0.4` / `fe51cb2` | failure, 2m32s | windows-x64 | `Run Rust workspace test suite` | Same owner assertion. `fe51cb2` fixed the PowerShell 5.1 module path, which was a separate fault on the same test. | `8875aed` |
| **46873434819** | **`v2.0.4` / `8875aed`** | **success, 5m04s** | — | — | — | All of the above |

## Which job dies, and why

- **`build-native` → `windows-x64`** was the last blocker. `cargo test --workspace`
  runs `lokahi-gate`'s `windows_audit_acl_sets_current_user_as_owner`. The test
  assumed the hardened path is owned by the current user. On an elevated GitHub
  token the creating token stamps `TokenOwner` (`BUILTIN\Administrators`) instead.
  The product already accepts either (`is_current_windows_private_owner`); the
  test did not. `8875aed` taught the test the product's rule. A first failure on
  the same test was a different fault: Windows PowerShell 5.1 could not autoload
  `Microsoft.PowerShell.Security` because the inherited `PSModulePath` contained
  PowerShell 7 directories (`fe51cb2`).
- **`build-native` → `macos-arm64`** never started before `ddb4d91`: the matrix
  named `macos-latest` at the time of the successful run, but earlier revisions
  named `macos-14`, which GitHub retired on 2026-11-02. A retired label is a hard
  failure with no runner, so the job was cancelled with zero steps. Because
  `github-release` needs all three native legs, this silently blocked
  `publish-npm`. That is why v2.0.1 and v2.0.3 never reached npm.
- **`build-sbom`** failed in ~5s because `npm sbom` defaults to walking
  `node_modules`, and the job only checked out the repository and installed Node.
  Every run reported `ESBOMPROBLEMS` with "missing: ink@…, react@…". `09fd50d`
  added `--package-lock-only`; the SBOM job then passed in the 11:30 run.
- **`build-wasm`** never failed. It is the one job that has been green throughout.
- **`github-release`** was skipped, never failed: it `needs` all three build legs.
  When any leg failed or was cancelled, this job and `publish-npm` were skipped.
- **`publish-npm`** failed only at v2.0.1, on an older workflow that ran it
  directly: a single `regression.test.ts` assertion ("YOLO mode bypasses
  approval for shell tool") failed. In the current workflow it is gated behind
  `github-release`. In the successful run it passed every step: tag/version
  match, `npm ci`, lint, typecheck, build, `npm test`, `test:pack`, and
  `npm publish --provenance --access public`.

## Current state and boundaries

- The multi-job matrix is verified end-to-end by run 46873434819. Its
  `macos-arm64` log exists and shows `cargo test --workspace` and the release
  build passing.
- The `v2.0.4` tag exists on GitHub (`refs/tags/v2.0.4` → tag object `1d03c55`
  → commit `8875aed`). It is **not** present on the Gitea remote.
- T-220 remains deferred per instruction. This audit did not create, move or
  push any tag, and did not trigger a workflow run.
- The CI workflow on `main` is a separate failure surface (coverage and lint),
  tracked under T-200; it is not caused by `publish.yml`.

## How to re-check

```bash
gh run list --workflow=publish.yml --limit 10
gh run view 46873434819 --json jobs \
  --jq '.jobs[] | {name,conclusion}'
gh run view 46871869976 --log-failed   # the last windows-only failure
gh run view 46870010306 --log-failed   # SBOM + macOS symlink + Windows ACL
```
