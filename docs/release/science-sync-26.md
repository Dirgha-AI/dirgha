# Science Kit sync — standalone 26-test line into `packages/science-kit` (dirgha-M32)

Scope: one-way sync of the standalone Science Kit from the M29 staging snapshot to
standalone HEAD `c992078`. Local verification only; no version bump, tag, push or publish.

## Sync target

- Standalone tree: the Science Kit staging repository (outside this monorepo).
- Target commit confirmed at start and unchanged for the whole milestone: **`c992078`**
  (`feat(M2): standalone inspector server ...`, 26 tests + 1 docker-skip).
- Monorepo base: `211e003` (branch `mlai/dirgha-M32-science-sync`).

The M29 import was audited against the standalone history: the base copy is file-for-file
the tree at standalone `72f4dd2` minus seven files that were never imported
(`docs/CONSTRAINTS.md`, `docs/ENTERPRISE.md`, an internal business-strategy document,
`docs/MLAI-OPENCODE.md`, `docs/PILOT-SOW.md`, `integration/dirgha/README.md`,
`integration/dirgha/science.ts`). Of the 58 base files, 55 were blob-identical to
`72f4dd2`; the exceptions are itemised under *Excluded itemisation* below.

The audited delta is exactly `72f4dd2..c992078`, 13 files / 498 insertions / 4 deletions.

## Inventory

### NEW (9 copied)

| Path | Source commit |
|---|---|
| `science_kit/scan.py` | `91613e5` |
| `science_kit/sandbox.py` | `096ce07` |
| `science_kit/controlplane.py` | `096ce07` |
| `tools/inspector.py` | `c992078` |
| `tests/test_sandbox.py` | `bde16d5` |
| `tests/test_inspector.py` | `c992078` |
| `docs/RUNBOOK.md` | `91613e5` |
| `docs/DESKTOP-INSPECTOR.md` | `9331be6` |
| `docs/CONSTRAINTS.md` | `bde16d5` (docker proof entry) |

### MODIFIED (4 copied)

| Path | Change |
|---|---|
| `science_kit/loop.py` | `scan_blocked` pre-eval gate; budget-derived evaluator timeout |
| `science_kit/task.py` | `SCIENCE_SANDBOX=docker` dispatch; evaluator cwd confined to task root |
| `tests/test_p1.py` | scan-gate test, control-plane export test |
| `docs/MILESTONES.md` | M2/M4 checkbox truth updates |

### EXCLUDED (itemised, not silently dropped)

Present at `c992078`, absent from the monorepo, and **outside** the audited delta — not copied:

- `docs/ENTERPRISE.md` (`f3fc3df`), an internal business-strategy document (`b45a8fd`),
  `docs/MLAI-OPENCODE.md` (`d3f461a`), `docs/PILOT-SOW.md` (`af9d34e`) - pre-M29 business
  documents that the M29 import intentionally left out of `packages/`.
- `integration/dirgha/README.md`, `integration/dirgha/science.ts` (`af9d34e`) — pre-M29
  staging TS draft, superseded by the monorepo `src/cli/subcommands/science.ts`; no TS
  change belongs in this sync.

`.gitignore`: the monorepo copy is **preserved** (`.tmp-test/` entry from M29). The
standalone version also ignores `__pycache__/`, `*.py[cod]`, `runs/`, `.venv/`, `key.bin`,
`*.egg-info/`, `.venv-pack/`. Itemised here, deliberately not overwritten.

`problems.json` and `PROBLEMS.md`: the base copies already differed from standalone
`72f4dd2`, and neither file is touched by the five audited commits. Left untouched as
pre-existing drift; flagged rather than replaced.

`science_kit/__pycache__/`, `.tmp-test/`, `science-runs/`, keys/signing artefacts and run
envelopes: never copied. Exclusion grep over tracked paths returns 0 (below).

## Verification

Host **dirgha-server** (`srv1215542`), Python 3.12.3, Node 22.23.5, Docker 29.10.1 with a
**live daemon**, fresh archive of the staged tree (`git write-tree` + `git archive`),
run sequentially.

| Check | Baseline | After sync |
|---|---|---|
| Science Kit python suite | `Ran 22 tests`, OK | `Ran 27 tests`, OK (26 suite + 1 live-docker test; no skip because the daemon is present) |
| `mailbox` | 11 | 11 passed |
| `dag-ask` | 5 | 5 passed |
| `dag` | 4 | 4 passed |
| `a2a` | 20 | 20 passed |
| `node bin/dirgha.mjs science problems list` | exit 0 | exit 0, real rows |
| `node bin/dirgha.mjs demo` | digest `84f4…5d92` | `PASS 7/7`, digest `84f4b28780570302e85e7a97e806a186369f4517d30402d21f8f63cc96ec5d92` |

Where no Docker daemon exists the docker test skips by design: expect `26 passed,
1 skipped`. That is not the count measured here and must not be blended with it.

Commands (from the extracted tree):

```bash
cd packages/science-kit && python3 -m unittest discover -s tests -v
./node_modules/.bin/vitest run --dir src --config vitest.offline.config.ts src/__tests__/agent-mailbox.test.ts
./node_modules/.bin/vitest run --dir src --config vitest.offline.config.ts src/__tests__/fleet-dag-ask.test.ts
./node_modules/.bin/vitest run --dir src --config vitest.offline.config.ts src/__tests__/fleet-dag.test.ts
./node_modules/.bin/vitest run --dir src --config vitest.offline.config.ts src/__tests__/agent-a2a.test.ts
node bin/dirgha.mjs science problems list
node bin/dirgha.mjs demo
```

Hygiene: the python suite leaves only `.tmp-test/`, which the preserved `.gitignore`
covers, so `git status --porcelain` stays empty; tracked-path grep for
`tmp-test|\.pem$|science-runs|\.key$` returns 0 hits.

## Notes

- No TypeScript edit was needed: `src/cli/subcommands/science.ts` remains the generic argv
  pass-through and was not touched.
- The credential gate is a deliberately narrow regex subset (pilot-grade), not a SAST
  engine; findings are recorded as `scan_blocked` envelope events. The container runner
  requires an image that carries the task's dependencies and fails loudly rather than
  silently downgrading.
- **Desktop Science inspector is design-only.** `docs/DESKTOP-INSPECTOR.md` and the
  standalone `tools/inspector.py` data layer sync; the in-app implementation remains
  post-merge future work.
- The M30 receipt-pin rebaseline is excluded, as before; this tree stays on the M29 line.
