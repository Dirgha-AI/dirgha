# O129 dirgha-M39 — desktop evidence viewer (design view 3)

Milestone: `dirgha-M39-desktop-evidence-viewer`
Branch: `mlai/dirgha-M39-desktop-evidence-viewer` (base `accab83`, M37)
Status: local commits only — **nothing pushed, tagged or published.** No version
bump, no tag, no publish. Capabilities untouched.

## 1. Shape survey (read-only, before writing code)

Sources inspected:

- Standalone science-kit: `D:\Programs\Capy\workspace\xprize-qc\science-kit`
  (writers: `science_kit/loop.py`, `science_kit/evidence.py`,
  `science_kit/cli.py`, `science_kit/interop.py`;
  contract: `docs/DESKTOP-INSPECTOR.md` §3).
- Sealed real runs:
  `D:\Programs\Capy\workspace\xprize-qc\science-runs\<task>\<run>\evidence\`.

The seven real runs inspected and the evidence files they actually contain:

| run | `evidence/` contents |
|---|---|
| `circpack5/20261205T044325-b93d79` | `solver-result.json` |
| `h2o-evidence/20261205T101032-cf9b1e` | `solver-result.json` |
| `quantum-grover/20261205T044330-a1afb2` | `solver-result.json` |
| `robin-import/import-001` | `robin-summary.json` |
| `robin-import-ed25519/robin-import/import-001` | `robin-summary.json` |
| `sakana-circpack/20261205T102225-2d1e50` | `solver-result.json` |
| `sakana-circpack-ed25519/20261205T102734-2d1e50` | `solver-result.json` |

Observed field layouts:

- **`solver-result.json`** — two real variants:
  - loop shape (`science_kit/loop.py:123-128`; `h2o-evidence`,
    `sakana-circpack`):
    `{task_id, worker, baseline_score, best_score, steps, budget_exceeded}`.
  - worker shape (`quantum-grover`, `circpack5`):
    `{task_id, worker, baseline_score, sealed_best_score, solver:{…}}`.
  The viewer does not collapse these: it shows the file as recorded.
- **`posthoc.json`** — `science_kit/loop.py:110-119` writes
  `{attempts, baseline_score, best_score, delta_vs_baseline, best_step}`.
  **It is absent from all seven real runs**, so no sealed sample exercises a
  populated render. It stays in the fixed allowlist because the kit writer
  emits it; the renderer shows it as labelled raw JSON.
- **`ablations.json`** — `science_kit/loop.py:96-106` writes an **array**
  `[{label, score, exit_code}, …]`, and only when the worker defines
  `ablate()`. **It is absent from all seven real runs.** Also labelled raw.
- **`evidence.json`** — the external VeriQ pack. Written by
  `cli.py:121-130` (`science pack`) and copied by `loop.py:91-94` from the
  task's `evidence.json`. Shape validated in `science_kit/evidence.py:14-59`;
  canonical example `examples/quantum-pack/evidence.json`:
  ```
  {
    task_id,
    classical_baseline: {method, score, hardware, seeds[], wallclock_s},
    resources:         {logical_qubits, t_count, …},
    physical:          {architecture, qec_code, …},
    assumptions:       [{name, value, source, sensitivity:[lo, hi]}],
    limitations:       [string],
    claims:            [{text, evidence_refs:[section]}, …]   # sections:
                                                              # classical_baseline,
                                                              # resources, physical
  }
  ```
  None of the seven runs shipped a pack, so the assumptions / limitations /
  claims render is proven against the canonical example and a synthetic
  fixture trimmed to this layout, not against a sealed sample.
- **`robin-summary.json`** — the `science import-robin` output
  (`robin-import` runs): `{per_file_rows:{name:count}, source,
  top_candidates:[{name,score,source}], total_candidates}`. It is not a
  VeriQ pack, so it renders only as labelled raw JSON.

STOP rules: every evidence file lives inside `<run>/evidence/`, every name is
a fixed constant, and no path is caller-variable. No leg was stopped. The
`posthoc.json` / `ablations.json` absence is reported here rather than filled
with invented samples.

### Allowlist (itemised)

`evidence/solver-result.json`, `evidence/ablations.json`,
`evidence/posthoc.json` (the three named in the brief) plus
`evidence/evidence.json` (the external VeriQ pack the brief asks to render)
and `evidence/robin-summary.json` (proven standard in two real runs). Five
fixed names; no sixth and no caller-supplied filename.

## 2. Rust extension (`desktop/src-tauri/src/science_runs.rs`)

`science_runs_evidence { root, task, run }` returns
`{dirStatus, files:[{file, status, json?, error?}]}`:

- `dirStatus`: `present` | `absent` | `escaped` — separates "no evidence
  folder" from "folder present, file missing", without guessing.
- `status`: `present` | `absent` | `malformed` | `escaped`. The brief named
  the first three; `escaped` is the named per-file form of
  `SCIENCE_PATH_ESCAPE` (a security refusal is not a parse failure, so it
  does not reuse `malformed`).
- `json` is the parsed file exactly as recorded; `error` is a `SCIENCE_*`
  code for `malformed` (`SCIENCE_MALFORMED_JSON`, `SCIENCE_READ_FAILED`,
  `SCIENCE_FILE_TOO_LARGE`) or `escaped` (`SCIENCE_PATH_ESCAPE`).
- An absent file is a named `absent` row; a malformed file is a named error
  for that file only. The other rows always return.
- Per-file cap 8 MiB (`MAX_EVIDENCE_BYTES`); no other cap was invented.

Confinement reuses M37 verbatim, then adds one hop:

| step | implementation |
|---|---|
| canonical root | `canonical_root()` |
| component-checked ids | `resolve_run_dir()` → `checked_component` + `SCIENCE_INVALID_COMPONENT` |
| run under root | `resolve_run_dir()` → `ensure_under(root, …)` |
| evidence dir under the **run** | `resolve_evidence_dir()` canonicalizes `<run>/evidence` and requires `starts_with(run_dir)`; outside → every row `escaped` |
| file under the **run** | every canonical file is checked with the same component-aware `ensure_under(run_dir, …)`; a symlink out → that row `escaped` |
| fixed names only | `EvidenceFile::ALL`; no command parameter carries a name |

Rust tests added (8): allowlist exactness; traversal ids refused; absent-all
named; present/absent mix; malformed-one-others-ok; non-object JSON
(`ablations.json` is an array) left `present`; unix file-symlink escape;
unix folder-symlink escape.

## 3. TS evidence section

- `scienceTransport.readEvidence` calls `science_runs_evidence` and
  `parseEvidence` shape-checks the envelope (status enum, `json` required for
  `present`, `error` required for `malformed`/`escaped`).
- `parseEvidencePack` recognises only the real VeriQ fields
  (`assumptions`, `limitations`, `claims`/`evidence_refs`). Anything else
  returns `null`, and the panel renders a labelled raw-JSON block.
- The run detail gains an `Evidence` section: a text presence badge per fixed
  file (`present`/`absent`/`malformed`/`escaped`), assumptions with
  value + source + sensitivity, limitations, and claims with their refs as
  link-styled text (no navigation target). An all-absent run is one named
  empty sentence. An unknown pack shape never crashes the panel.
- No new UI stack or dependency; reuses the M37 component/styles and the
  inline i18n defaults. No writes anywhere.

## 4. Verification (`dirgha-server`, fresh archive, turnstile lease)

Fresh tree: `git archive HEAD` (code commit `b7a33c4`) → `/dev/shm/m39-verify`
(no `.git`, no local edits; `node_modules` symlinked to the existing base
install, the M35/M37 precedent). Rust target on `/dev/shm/m39-target`
because the server root filesystem is at 98%. Environment-only setup:
`mkdir -p desktop/build/sidecar/dist/deepcode-app-server` because
`tauri-build` asserts the bundled sidecar resource path exists and
`git archive` carries no build outputs (same class of placeholder as M37; no
source change).

Archive identity: 1497 tracked files (matches
`git ls-tree -r --name-only HEAD | wc -l`); `package-lock.json`
`690f2b1f…` and `desktop/package-lock.json` `599fd944…` are byte-identical to
the installed base tree. Nothing was installed or fetched.

Host: Linux 6.8.0-151-generic x86_64 · Node v22.23.5 · npm 10.9.9 ·
vitest 5.1.2 · rustc/cargo 1.100.1.

### Desktop

```
$ cd desktop && npm run typecheck
> tsc --noEmit
DESKTOP_TYPECHECK_EXIT:0

$ npm test
 Test Files  81 passed (81)
      Tests  618 passed (618)
DESKTOP_TEST_EXIT:0
```

M37 baseline (cited, not re-run): **81 files / 609 tests**. Final **81 / 618**,
i.e. +0 files / +9 tests:

| test file | new tests |
|---|---|
| `src/features/science/scienceTransport.test.ts` | 5 (evidence envelope states, name refusal, unknown status / missing json, pack recognition, unknown-shape `null`) |
| `src/features/science/SciencePanelPage.test.tsx` | 4 (pack render with refs, malformed beside a good file, named empty state, unknown-shape raw fallback) |

One existing M37 assertion changed: it asserted the evidence viewer was
deferred; it now asserts the pack's assumption renders. No test was removed.

### Rust (desktop crate)

```
$ cd desktop/src-tauri
$ CARGO_TARGET_DIR=/dev/shm/m39-target CARGO_PROFILE_{DEV,TEST}_DEBUG=0 \
    CARGO_INCREMENTAL=0 cargo test --offline --lib -- --test-threads=1
running 24 tests
...
test result: ok. 24 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.05s
CARGO_TEST_EXIT:0
```

M37 baseline: 16. Final 24 = **+8**: the eight `science_runs::tests::evidence_*`
/ symlink tests listed in §2.

### Root (diff is `desktop/` + note only)

```
$ npm run typecheck        → ROOT_TYPECHECK_EXIT:0
$ npm run lint             → ROOT_LINT_EXIT:0

$ npx vitest run --dir src --config vitest.offline.config.ts \
    src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts \
    src/__tests__/fleet-dag.test.ts src/__tests__/agent-a2a.test.ts
 Test Files  4 passed (4)
      Tests  40 passed (40)          # mailbox 11 / dag-ask 5 / dag 4 / a2a 20
ROOT_FOCUSED_EXIT:0

$ npm run build            → ROOT_BUILD_EXIT:0   # needed before demo; no tracked output
$ node bin/dirgha.mjs demo
[2/7] Policy pin          demo/policy.json -> extensions/firefox-mv3/lokahi_gate.wasm  sha256:03da56254effccad  matches
[6/7] Verify receipt      PASS  chain 4/4, signature valid (ed25519)
[7/7] Tamper check        PASS
RESULT PASS  7/7 checks
receipt digest sha256:dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63
DEMO_EXIT:0
```

The focused run prints `[Dirgha] sqlite-vec extension failed to load …` and
`sync-index startup failed …` from the a2a test's hermetic HOME; both are
warnings in that test, it exits 0, and the suite is green.

Capabilities diff vs `accab83`:

```
$ git diff accab83 HEAD -- desktop/src-tauri/capabilities
(no output)
```

## 5. Diff surface

```
$ git diff --stat accab83 HEAD -- desktop/
 desktop/src-tauri/src/lib.rs                       |  20 ++
 desktop/src-tauri/src/science_runs.rs              | 355 ++++++++++++++++++++-
 .../src/features/science/SciencePanel.module.css   | 123 +++++++
 .../src/features/science/SciencePanelPage.test.tsx | 153 ++++++++-
 desktop/src/features/science/SciencePanelPage.tsx  | 294 ++++++++++++++++-
 .../src/features/science/scienceTransport.test.ts  | 134 ++++++++-
 .../src/features/science/scienceTransport.ts       | 239 +++++++++++++-
 7 files changed, 1297 insertions(+), 21 deletions(-)
```

`git diff --name-only accab83 HEAD` lists those seven `desktop/` paths plus
this note (`docs/release/desktop-evidence-viewer-m39.md`) and nothing else.
**0 paths** in `packages/`, `src/`, `bin/`, `.github`/workflows, dependencies
or the wasm pin. The capabilities tree is byte-identical (§4).

## 6. Limitations

- Structured assumptions / limitations / claims render only from
  `evidence/evidence.json`. None of the seven sampled sealed runs contains a
  pack, so that path is proven against the canonical example and a trimmed
  synthetic fixture; no sealed sample exercised it.
- `posthoc.json` and `ablations.json` are in the allowlist because the kit
  writers emit them, but they are truly absent from the sampled runs. The
  production samples therefore exercise their `absent` and raw-JSON paths
  only, not a real populated render.
- `robin-summary.json` has no structured renderer; it is labelled raw JSON.
- The evidence panel reads on run selection and does not watch the folder.
- Unix-only symlink tests are `#[cfg(unix)]`: they ran on `dirgha-server`
  (Linux) and are skipped on Windows. Windows path canonicalization follows
  the same `std::fs::canonicalize` + `starts_with` code path but was not
  exercised by the escape tests there.
- Read-only: no writes, no run/init/pack/paper/import-robin, no key handling.
- `cargo fmt --check` is informational here: the desktop toolchain on
  `dirgha-server` has no `rustfmt` component installed and CI does not gate on
  it. `cargo test` compiles cleanly.

## 7. Ready / not ready

Ready to sequence after the M38 merge: the diff is a pure `desktop/` Rust+TS
slice plus this note, with no `packages/`, `src/cli`, workflow, dependency,
pin or capability change. Not a release by itself: no persisted root, no
folder watch, and the two shell-written files (`posthoc`, `ablations`) still
lack a sealed sample.

Not run: `npm run test:pack`, `npm run test:e2e`, root `cargo test
--workspace`, a desktop binary build, any push/tag/publish. No baseline
failure was observed; the one failure during development was this
milestone's own over-specific test query (three raw-file summaries share one
label), fixed before the final run.

## Addendum — O130 recovery session (`dirgha-M39b-desktop-evidence-recover`)

### A1. The recovery brief's premise was wrong (sequencing record)

The brief said M39 had died mid-transport with no commits, panel untouched and
zero new tests, leaving +432 lines of partial work. The original M39 worker
(PID 21068) was **alive** when the recovery session started. While the
recovery session read the tree, that worker committed the slice itself:

| commit | content |
|---|---|
| `8ebc27f` | Rust command + confinement + 8 tests (the snapshot's Rust hunks) |
| `b7a33c4` | evidence transport + panel section + CSS + 9 tests |
| `e59a2f2` | this note |

The recovery session wrote nothing while the author process was alive
(POLICY: one writer per repo/worktree). Its first audit snapshot — three files
(`lib.rs`, `science_runs.rs`, `scienceTransport.ts`), +432/−1, with the panel
props threaded but `EvidenceSection` not yet defined — is preserved as
`m39b-adoption.diff` in the factory temp area.

**Preserved vs rewritten vs discarded:**

- **Preserved verbatim** into `8ebc27f`: `ScienceEvidence`/`ScienceEvidenceFile`
  types, the five-name `EvidenceFile::ALL`, `resolve_evidence_dir`,
  `read_evidence_file`, `read_evidence`, the `lib.rs` registration and the
  eight Rust tests. Reviewed line by line against the brief (fixed names, no
  caller filename, component-aware containment relative to the run dir, 8 MiB
  cap, named absent/malformed/escaped states, argv untouched); no change was
  required.
- **Preserved verbatim** into `b7a33c4`: `parseEvidence`, `parseEvidencePack`,
  `readEvidence` and the transport/panel contracts.
- **Completed after the snapshot** (not present in it): `EvidenceSection`,
  `PackView`, `RawEvidence`, `EvidenceFileRow`, the CSS, and all nine TS tests.
- **Discarded: nothing.** Every snapshot hunk survived into a commit.

The author session disclosed one development failure (a test asserted a single
raw-fallback label while three raw summaries share it), fixed before its final
run. The final note-only commit `e59a2f2` differs from the commit the battery
archived (`27924c6`) and from code tree `b7a33c4` only in this note's
diff-table numbers (`git diff --stat 27924c6 e59a2f2`: one file, 4+/4−).

### A2. Independent verification (second session)

Verified from a **fresh `git archive` of `27924c6`**, whose code tree is
byte-identical to the final `e59a2f2` (the only difference is the 4 corrected
numbers in this note): 1,498 tracked files;
`package-lock.json` `690f2b1f…` and `desktop/package-lock.json` `599fd944…`
byte-identical to the installed base tree. The battery ran in an **isolated
directory** (`/dev/shm/m39b-verify`) without the turnstile lease because the
lease was still held by the author session and queued behind it was a live
`arniko-M19` verification; this is the disclosed isolated-dir precedent the
brief allows (the same exception M38 recorded). No source was edited on the
server.

Host: Linux 6.8.0-151-generic x86_64 · Node v22.23.5 · npm 10.9.9 ·
cargo/rustc 1.100.1.

```
$ cd desktop && npm run typecheck
DESKTOP_TYPECHECK_EXIT:0

$ npm test
 Test Files  81 passed (81)
      Tests  618 passed (618)
DESKTOP_TEST_EXIT:0

$ CARGO_TARGET_DIR=/dev/shm/m39b-target CARGO_PROFILE_{DEV,TEST}_DEBUG=0 \
    CARGO_INCREMENTAL=0 cargo test --offline --lib -- --test-threads=1
test result: ok. 24 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
CARGO_TEST_EXIT:0

$ npm run typecheck            → ROOT_TYPECHECK_EXIT:0
$ npm run lint                 → ROOT_LINT_EXIT:0

$ npx vitest run --dir src --config vitest.offline.config.ts \
    src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts \
    src/__tests__/fleet-dag.test.ts src/__tests__/agent-a2a.test.ts
 Test Files  4 passed (4)
      Tests  40 passed (40)
ROOT_FOCUSED_EXIT:0

$ npm run build                → ROOT_BUILD_EXIT:0
$ node bin/dirgha.mjs demo
RESULT PASS  7/7 checks
receipt digest sha256:dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63
DEMO_EXIT:0
```

These numbers match the author's run exactly (81/618, 24, 40, 7/7,
`dda5a4a2…`). Capabilities and diff surface:

```
$ git diff accab83 HEAD -- desktop/src-tauri/capabilities
(no output)

$ git diff --stat accab83 e59a2f2      # verified code+note tree
 8 files changed, 1577 insertions(+), 21 deletions(-)
 7 desktop/** paths + docs/release/desktop-evidence-viewer-m39.md; nothing else.
 This recovery addendum commit adds only this note; no code path changes.
```

**Independence disclosure:** this verification ran on the same model and
provider as the author (DeepSeek via TokenRouter), per Salik's standing
no-Coarena rule, so **model-level independence is not available**. Only
process independence was exercised: a separate session, a fresh archive,
independently issued commands and their exit codes.

### A3. Turnstile / environment repairs (disclosed)

- The turnstile was deadlocked by an abandoned queue-head ticket
  `000009-dirgha-M38-desktop-merge` whose process had already exited; the
  acquire script has no stale-ticket pruning. The recovery session archived
  the ticket under `queue/archive/` (never deleted silently) and recorded the
  repair in `/root/dirgha-test/turnstile-repairs.log`. M39 then claimed the
  lease and ran its own green battery.
- Reclaimed 2.8 GB of stale `/dev/shm/m38*-target` cargo caches belonging to
  the completed M38 milestone so the Rust build could not hit ENOSPC (same
  repair log).
- Not run by the recovery session: `npm run test:pack`, `npm run test:e2e`,
  root `cargo test --workspace`, a desktop binary/Tauri bundle build, and any
  push/tag/deploy/publish.

### A4. Ready / not ready

Unchanged from §7: ready to sequence after the M38 merge (desktop-only diff
against `accab83`), not a release by itself.
