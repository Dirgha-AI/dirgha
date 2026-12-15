# Review #11 - Architecture fit: eval spine vs kernel, evidence, skills, bench, flywheel

- Branch: `feat/2.1.12-evidence-spine` (base commit `3438fca18`)
- Scope: `src/kernel/agent-loop.ts`, `src/eval/`, `src/evidence/`, `src/skills/`, `bench/`, `crates/flywheel-engine/src/lib.rs`
- Mode: read-only. No source edited.

## Verdict

The layering direction is right: the kernel knows nothing about eval, and `src/eval` imports the kernel rather than the reverse (`src/eval/regression.ts:12-15`). The evidence layer is genuinely standalone (`src/evidence/canonical.ts:3-8` explains why it does not import the policy engine). The Wave 1 eval modules are individually clean.

The architecture problem is that there are now **three competing orchestration points** for an eval run and **no shared data contract** between them:

1. `runRegressionSuite` already runs the agent loop, builds an `EvalReport`, and checks artifacts (`src/eval/regression.ts:24-111`).
2. The Wave 2 `runEvalSuite` contract adds a second orchestrator (`src/eval/runner.ts`, WAVE2.md:22-44).
3. The `swe-bench` / `terminal-bench` stubs return empty reports with no path to either (`src/eval/swe-bench.ts:21-32`, `src/eval/terminal-bench.ts:16-27`).

If `runner.ts` stays a peer of `regression.ts` instead of becoming the layer below it, the spine will keep two budget systems, two report builders, two timeout paths, and two artifact checkers that drift. The runner must be the only orchestrator; every track (regression, SWE-bench, Terminal-Bench) must become a `TaskExecutor` + suite loader plugged into it.

A second structural gap: the eval spine and `flywheel-engine` have no typed bridge. The crate's "benchmark scorecard" is hardcoded constants (`crates/flywheel-engine/src/lib.rs:338-357`), while the eval spine produces the real numbers. They currently cannot tell the same story.

---

## 1. Duplication

| ID | Severity | Duplication | Evidence |
|---|---|---|---|
| D1 | High | Agent-loop execution + report assembly exists in `regression.ts` and is re-implemented in `runner.ts` | `src/eval/regression.ts:24-41`, `:43-95`; `src/eval/runner.ts:44-89` |
| D2 | High | Artifact verification duplicated, and the regression copy is weaker (no containment, no symlink check) | `src/eval/regression.ts:97-111` vs `src/eval/verifier.ts:40-82` |
| D3 | High | Sandbox creation duplicated: `mkdtempSync` with no cleanup vs the real sandbox module | `src/eval/regression.ts:44` vs `src/eval/sandbox.ts:22-34` |
| D4 | Medium | Exact McNemar test implemented twice | `src/eval/gate.ts:74-85` vs `src/eval/stats.ts:98-108` |
| D5 | Medium | `EvalReport` totals built ad hoc in three places | `src/eval/regression.ts:31-40`, `src/eval/runner.ts:77-87`, `src/eval/__tests__/fixtures.ts` |
| D6 | Medium | Three incompatible usage shapes (`usage.costUsd` vs `usd`, plus wall time) | `src/eval/types.ts:19`, `src/eval/trajectory.ts:19-23`, `src/eval/budget.ts:21-26` |
| D7 | Medium | Three canonical-JSON implementations | `src/eval/fingerprint.ts:49-74`, `src/evidence/canonical.ts:12-34`, `src/safety/lokahi-crypto.ts` |
| D8 | Medium | `bench/capability-bench.mjs` will re-implement Wilson/p50/p95 in plain JS with no drift guard | WAVE2.md:67-69 vs `src/eval/stats.ts:23-61` |
| D9 | Low | Empty-report literals copy-pasted across the two benchmark stubs | `src/eval/swe-bench.ts:21-32`, `src/eval/terminal-bench.ts:16-27` |
| D10 | Low | Three run-log shapes with overlapping vocabularies: `EvalReport`, `TrajectoryRecord`, `SessionEntry` | `src/eval/types.ts:22-31`, `src/eval/trajectory.ts:38-52`, `src/context/session.ts:16-38` |

### D1/D3 - `regression.ts` is a proto-runner and a leaky one

`runOne` creates a temp dir with `mkdtempSync` (`regression.ts:44`) and never removes it - `sandbox.ts` exists precisely for this (`sandbox.ts:22-34`). It builds its own totals (`regression.ts:31-40`), its own usage accumulation from `usage` events (`regression.ts:51-59`), its own artifact check (`regression.ts:97-111`), and its own exception-to-result conversion (`regression.ts:85-92`). Every one of those is a runner responsibility in the Wave 2 contract (WAVE2.md:44). Keep `regression.ts` as a suite/executor definition; delete its orchestration.

### D2 - the weaker verifier is the one shipping

`checkArtifact` joins the artifact path without containment (`regression.ts:100`), while `verifyArtifact` resolves, checks `isInside`, and compares realpaths to stop symlink escapes (`verifier.ts:40-63`). Two implementations of a security-relevant check means the unsafe one will eventually be the one a track uses. One verifier only.

### D4 - gate vs stats

Wave 1 was told not to import `stats.ts` from `gate.ts` (COORDINATION.md:216). Wave 2 is the moment to unify: `gate.ts` should import a shared `mcnemarExact` from `stats.ts` (or `stats.ts` should export the primitive and both use it). Two implementations of a p-value can disagree, and the gate is what decides adoption.

### D6 - usage types

`EvalResult.usage` is `{ inputTokens, outputTokens, costUsd }` (`types.ts:19`), `TrajectoryUsage` is the same shape again (`trajectory.ts:19-23`), and `BudgetUsage` renames cost to `usd` and adds `wallMs` (`budget.ts:21-26`). Define one `Usage` in `src/eval/usage.ts`; let the budget keep its `wallMs` extension locally.

### D7 - canonical JSON

`fingerprint.hashJson` sorts keys and calls `JSON.stringify` (`fingerprint.ts:49-74`). That is *not* RFC 8785 and will disagree with the evidence layer for numbers (e.g. `1e21`, `-0`) and for `undefined`. Since `src/evidence/canonical.ts` is deliberately dependency-free (`canonical.ts:3-8`), eval can import it without pulling in the policy engine: `hashJson` should be `sha256Hex(canonicalizeJcs(value))`.

### D8 - bench drift

`capability-bench.mjs` is specified as zero-dependency and will recompute Wilson, p50, p95 and total cost from a report JSON. `stats.ts` and `reporter.ts` already do exactly this. A zero-dependency script is a defensible constraint, but then check in a golden `EvalReport` fixture plus the expected scorecard and assert both implementations agree in `stats.test.ts`. Otherwise the bench will silently disagree with the report it is supposed to summarize.

---

## 2. Missing seams

| ID | Severity | Missing seam | Where |
|---|---|---|---|
| S1 | Blocker | `acceptCommand` and `tags` are parsed and then dropped, so the shipped smoke suite's acceptance commands can never run | `src/eval/suite.ts:102-108` vs `:152-162`; `src/eval/types.ts:5-12`; `src/eval/verifier.ts:84-117` |
| S2 | High | No `TaskExecutor` adapter from `runAgentLoop` to the runner contract | WAVE2.md:29-30; `src/kernel/agent-loop.ts:423-1052` |
| S3 | High | No `EventStream` -> `TrajectoryRecord` recorder; `trajectory.ts` has no producer | `src/kernel/agent-loop.ts:645-670`; `src/eval/trajectory.ts:85-96` |
| S4 | High | No run-artifact store, and `redact.ts` has no caller | `src/eval/redact.ts:66-97`; nothing imports it outside tests |
| S5 | High | `ReportExtras` is a side channel: `writeReport` drops fingerprint and gate | `src/eval/reporter.ts:13-17`, `:84-87` |
| S6 | High | No typed eval <-> flywheel contract | `crates/flywheel-engine/src/lib.rs:224-236`, `:279-358` |
| S7 | Medium | `timeoutMs` and `signal` are not plumbed into the loop from a task | `src/eval/types.ts:11`; `src/eval/regression.ts:67-76` |
| S8 | Medium | Eval suites cannot toggle skills, so skill/recipe changes are unmeasurable | `src/skills/runtime.ts:16-41`; `src/cli/main.ts:1056`; `src/kernel/agent-loop.ts:63` |
| S9 | Medium | No eval -> evidence attestation (a gate decision is not signed or ledgered) | `src/evidence/ledger.ts:76-98`; `src/evidence/capture.ts:26-52` |
| S10 | Medium | `EvalReport` has no provider, harness version, fingerprint or gate fields | `src/eval/types.ts:22-31` vs `src/eval/fingerprint.ts:20-33` |
| S11 | Low | The eval barrel exports only 5 modules, and one of them drags the kernel + providers into every import | `src/eval/index.ts:1-5`; `src/eval/regression.ts:12-15` |

### S1 - acceptance commands are structurally unreachable

`parseEvalSuite` validates `acceptCommand` (`suite.ts:107-108`) and the committed dataset uses it on 3 of 5 tasks (`datasets/eval/regression-smoke.json`, tasks `config-json`, `math-module-with-test`, `safe-check-script`). `toEvalTasks` then drops it (`suite.ts:152-162`), and the runner contract takes `EvalTask[]` (`WAVE2.md:32`), which has no such field (`types.ts:5-12`). Net effect: the acceptance half of the smoke suite silently does nothing. Fix by making the runner consume `EvalTaskSpec` (or an `EvalCase` that extends `EvalTask` with `acceptCommand`/`tags`), and have the executor call `verifyCommand` (`verifier.ts:84-117`).

### S2/S3 - the loop is observable but not recordable

`runAgentLoop` emits everything through `EventStream` (`agent-loop.ts:645-670`, `:1029-1043`) and returns only the final `messages`, `usage`, `stopReason`, `turnCount` (`agent-loop.ts:1045-1052`). That is enough for a report, not for a trajectory. A recorder adapter subscribing to the event stream is the natural seam; it must live in `src/eval`, not in the kernel, so the kernel stays eval-free.

Two concrete limits the recorder will hit:

- The `usage` event carries tokens but no cost (`src/kernel/types.ts:88-92`); cost is only computed inside the loop (`agent-loop.ts:917-923`) and surfaced in `agent_end.usage`. Per-step cost is therefore unattributable; either accept step-level tokens only and put cost on the final record, or add `costUsd` to the usage event (a kernel change that must be justified).
- `tool_exec_end` carries `metadata` (`types.ts:78-86`) - which is where governed-action receipt inputs live (`src/tools/exec.ts:76-84`, `src/kernel/action-pipeline.ts:310-341`) - but `TrajectoryStep` has no `metadata` field (`trajectory.ts:25-36`). Eval trajectories therefore lose the only link between a tool call and its evidence receipt. Add `metadata?: Record<string, unknown>` to `TrajectoryStep` (redacted on write).

### S4/S5 - artifacts and extras

Nothing in the tree defines where a report or trajectory is written, and `redact.ts` is dead code outside its test. The runner should own a small `artifacts.ts`: `evalRunDir(fingerprintKey)` -> write `report.json`, `report.md`, `trajectories/*.jsonl`, applying `redactValue` (`redact.ts:95-113`) to every persisted payload.

Separately, `renderMarkdown(report, extras)` accepts extras (`reporter.ts:62-80`) but `writeReport(path, report)` does not (`reporter.ts:84-87`). A `.md` file written through `writeReport` loses the fingerprint key and gate verdict - exactly the fields that make a report auditable. Either extend `writeReport(path, report, extras?)` or, better, persist an envelope (see §5, `EvalRunArtifact`).

### S8 - skills are a contextTransform, so eval can measure them only if the suite can say which

Skill injection happens by composing `injectSkills` into the loop's `contextTransform` (`src/cli/main.ts:1056`, `agent-loop.ts:63`, `:524-526`). The seam already exists and the kernel needs no change. What is missing is suite vocabulary: `EvalTaskSpec` has `tags` but no `skills?: string[]` (`suite.ts:14-23`). If the flywheel is allowed to search prompt/session-hook dimensions, eval must be able to switch skills per task, or those dimensions are unmeasurable.

### S11 - the barrel defeats the lazy-startup rule

`src/eval/index.ts:2` re-exports `regression.js`, which statically imports the agent loop, `ProviderRegistry` and the tool registry (`regression.ts:12-15`). Any consumer that imports an eval type pulls the whole kernel/provider graph at module load. This repo treats that as a first-class cost (the subcommand barrel comment at `src/cli/subcommands/index.ts:1-24`). Keep the pure modules in the barrel; export executors from a separate entry point (or make them lazy).

---

## 3. Where the runner belongs

**`src/eval/runner.ts`, as pure orchestration that imports nothing from `src/kernel`.**

Rationale:

- Dependency direction is already eval -> kernel (`regression.ts:12-15`). Putting the runner in `src/kernel/subagents/` or similar would force the kernel to know about `EvalTask`, `EvalBudget` and `TrajectoryRecord`, creating a kernel -> eval cycle.
- The Wave 2 contract is explicitly executor-injected (`RunEvalOptions.execute`, WAVE2.md:31-33). That is what keeps it testable with fake executors and independent of providers - the single most valuable property of the design.
- The agent-loop-specific code belongs in an adapter, not in the runner: `src/eval/executors/agent-loop.ts`, exporting `createAgentLoopExecutor(...): TaskExecutor`. It owns provider selection, tool registry, sandbox cwd, approval mode, timeout signal, and the trajectory recorder.
- `regression.ts`, `swe-bench.ts`, `terminal-bench.ts` then become thin tracks: load a suite -> build an executor -> call `runEvalSuite`. Their current empty-report stubs (`swe-bench.ts:21-32`, `terminal-bench.ts:16-27`) should disappear.
- The CLI surface belongs in `src/cli/subcommands/eval.ts` plus a `SUBCOMMAND_MANIFEST` entry (`src/cli/subcommands/index.ts`). Note WAVE2.md:113 says `cli/subcommands/eval.ts`; the real path is `src/cli/subcommands/eval.ts`.

Runner responsibilities (and nothing else): task ordering, budget accounting, abort handling, per-task exception conversion, progress callbacks, and assembling `EvalReport` + `TrajectoryRecord[]` + `stoppedReason`. Artifact writing and redaction go to `artifacts.ts`; report math goes to `report.ts`; gate math goes to `gate.ts`/`stats.ts`.

---

## 4. Recommended module layout

```text
src/eval/
  types.ts                # EvalTask/EvalResult/EvalReport; add schemaVersion, provider,
                          # fingerprintKey, gate? (or move to an EvalRunArtifact envelope)
  usage.ts                # NEW: one Usage type shared by result/trajectory/budget
  paths.ts                # NEW: isInside / assertInside / safeRelative (single implementation)
  suite.ts                # parse + validate; toEvalTasks no longer drops acceptCommand/tags
  dataset.ts
  fingerprint.ts          # hashJson = sha256Hex(canonicalizeJcs(v)) via evidence/canonical.ts
  budget.ts
  stats.ts                # owns mcnemarExact; exported for gate
  gate.ts                 # imports stats; no local p-value
  report.ts               # NEW: buildEvalReport(results, meta); EvalRunArtifact envelope
  report-diff.ts
  reporter.ts             # render* only; writeReport takes the envelope
  redact.ts
  sandbox.ts              # only sandbox implementation
  verifier.ts             # only artifact/command verifier
  trajectory.ts
  trajectory-recorder.ts  # NEW: EventStream -> TrajectoryRecord (redacted steps)
  executors/
    types.ts              # NEW: TaskExecutor / TaskExecution
    agent-loop.ts         # NEW: runAgentLoop adapter (provider, tools, cwd, signal, recorder)
  tracks/
    regression.ts         # suite loader + executor factory
    swe-bench.ts
    terminal-bench.ts
  adoption.ts             # NEW: EvalTrialReceipt (TS <-> flywheel contract)
  artifacts.ts            # NEW: run dir convention + redacted persistence
  runner.ts
  index.ts                # pure exports only; executors/tracks via separate entry
```

This keeps `runner.ts` dependency-free, gives every track one shape, and leaves exactly one implementation of paths, usage, verification, report math, p-value and canonical JSON.

---

## 5. How tracks connect to the flywheel

The crate searches a harness recipe over 8 HELIX dimensions (`crates/flywheel-engine/src/lib.rs:90-102`) and records outcomes as `(task_succeeded, token_reduction_ratio)` (`lib.rs:224-236`). The eval spine produces per-task pass/fail, per-suite pass rates, Wilson intervals, lift, p-values and token/cost usage. Today nothing connects them: `run_rsi_arena_benchmark` invents its own trials (`lib.rs:317-331`) and its scorecard is hardcoded (`lib.rs:338-357`, `simulated: true` at `:355`).

Recommended contract (a plain JSON document, versioned, written by `adoption.ts` and read by `native-host`):

```jsonc
{
  "schemaVersion": 1,
  "recipeId": "rcp_02_helix_compact_dom",
  "parentRecipeId": "rcp_01_baseline_raw_dom",
  "mutatedDimension": "tools",
  "portId": 48,
  "suite": "regression-smoke",
  "suiteHash": "<sha256>",
  "fingerprintKey": "<16 hex>",
  "model": "...",
  "provider": "...",
  "total": 10, "passed": 7,
  "passRate": 0.7,
  "wilsonLow": 0.39, "wilsonHigh": 0.89,
  "liftPp": 20.0,
  "pValue": 0.021,
  "costUsd": 0.42,
  "inputTokens": 12000, "outputTokens": 3000,
  "gate": { "preset": "rsi", "pass": true, "reasons": [] }
}
```

Mapping rules I recommend:

1. **Reward is the Wilson lower bound, not the raw pass rate.** With 5-10 tasks, raw pass rate is noise; the lower bound penalizes small suites, which is exactly what UCB should see. `wilsonInterval` already exists (`stats.ts:23-38`).
2. **A trial is admitted only if the gate passes** against the parent recipe's report, using `GATE_PRESETS.rsi` (`src/eval/policy-presets.ts:31-40`). `AgentPilotSearchState::admit_verified_candidate` currently checks only `lokahi_red_team_passed`, port range and signature (`lib.rs:212-222`); the eval gate should be the second admission criterion, not an afterthought.
3. **Token reduction** = `clamp01(1 - candidateTokens / baselineTokens)` computed from `EvalReport` usage, not passed in by hand.
4. **The search must not own the objective.** `HelixDimension` currently includes `Acceptance` and `Policy` (`lib.rs:93-102`). If those are mutable, the optimizer can pass by weakening its own acceptance command or gate. Split the enum into `MutableDimension` (Shell, SessionHooks, Config, Prompt, Tools, TurnLoop) and a frozen `HarnessPolicy` (Acceptance, Policy, suite, gate preset) that only a human-signed change can touch. This is the single most important architectural rule of the flywheel.
5. **Separate identity from statistics.** `HarnessRecipeLockfile` embeds `trials` and `total_reward` (`lib.rs:106-118`), but `verify_signature` does not cover them (`lib.rs:157-170`), so `mean_score` (`lib.rs:190-196`) reads unsigned, mutable numbers. Keep the signed lockfile as identity only; keep search statistics in `AgentPilotSearchState` keyed by `recipe_id`.
6. **Key path is cwd-relative.** `load_or_create_flywheel_signing_key` hardcodes `data/keys/flywheel_ed25519.key` (`lib.rs:63-64`). An eval run executes in a sandbox cwd, so it will either create a key inside the sandbox or fail to find the real one. Take the key path as a parameter.
7. **Delete the hardcoded scorecard.** `SixBenchmarkScorecard` (`lib.rs:258-275`) should be a projection over real `EvalReport`s; keeping constants at `lib.rs:338-357` while the spine produces real numbers guarantees the two diverge and makes the `simulated: true` disclaimer the only honest field.

Track ownership: `regression` is the fast inner loop (smoke), `swe-bench` is the slow outer validation, `terminal-bench` is the environment stress track. The flywheel should see all three with different weights, never a single averaged number, and never a track whose suite hash differs from the one recorded in the fingerprint.

---

## 6. Bench

`bench/` currently measures the published CLI artifact (`bench/README.md:1-14`) via PowerShell (`bench/cli-bench.ps1`). `capability-bench.mjs` measures an eval report - different input, different audience, still legitimately "bench". Keep it in `bench/`, but:

- It must consume the `EvalRunArtifact` envelope and print `fingerprintKey`, `suiteHash` and gate verdict, so a scorecard is traceable to a run.
- It must not be the only implementation of the math: add a golden report fixture shared with `stats.test.ts`/`reporter.test.ts` (see D8).
- `bench/README.md` should document both harnesses; right now it documents only the CLI one.

---

## 7. Must fix before 2.1.12

1. **S1** - make `acceptCommand` reachable (runner consumes `EvalTaskSpec`/`EvalCase`; executor calls `verifyCommand`). The committed smoke suite currently ignores 3 of its 5 acceptance commands.
2. **S2 + D1** - land `runner.ts` first, then reduce `regression.ts` to an executor factory; do not ship two orchestrators.
3. **S3** - add the event-stream trajectory recorder (with `metadata` on steps and redaction) or the `TrajectoryRecord` contract is unfulfillable.
4. **D2 + D3** - delete `checkArtifact` and the raw `mkdtempSync`; use `verifier.verifyArtifact` and `sandbox.createSandbox`.
5. **S5** - stop dropping `ReportExtras` on write; persist an envelope with fingerprint and gate.
6. **D4** - one McNemar implementation shared by `gate.ts` and `stats.ts`.
7. **D7** - fingerprint hashes through `evidence/canonical.ts`.
8. **S11** - keep kernel imports out of the eval barrel.

## 8. Before 2.1.15 Forge (flywheel bridge)

- S6 contract + `adoption.ts`, and remove the hardcoded scorecard.
- Split `HelixDimension` into mutable vs frozen (`lib.rs:93-102`).
- Separate signed recipe identity from search statistics (`lib.rs:106-118`, `:157-196`).
- Parameterize the key path (`lib.rs:63-64`).
- S9: decide whether a gate PASS that authorizes adoption is signed into the evidence ledger. If yes, `EvidenceLedger.append` (`src/evidence/ledger.ts:76-98`) is the seam; the receipt is about the *adoption action*, not about the eval result being true.

## 9. What is already right (do not regress)

- Kernel purity: `agent-loop.ts` imports no eval, skills, or evidence module.
- `TaskExecutor` injection in the runner contract (WAVE2.md:29-33) - keep the runner provider-free.
- Evidence isolation: `src/evidence/canonical.ts` is dependency-free and `decision-receipt.ts` verifies offline (`src/evidence/decision-receipt.ts:1-14`).
- Skills injection through `contextTransform` (`src/skills/runtime.ts:16-41`) - the kernel needs no change to support skill evals.
- Wave 1 modules are strict, validated, and reject untrusted JSON with field paths (`trajectory.ts:114-145`, `suite.ts:116-138`, `dataset.ts:71-95`).

## 10. Non-blocking notes

- `package.json` is still `2.1.10` while the branch targets 2.1.12; the fingerprint records git sha but not the harness version (`fingerprint.ts:20-33`). Add a `harnessVersion` field so a published-tarball run is identifiable without git.
- `EvalReport` has no provider (`types.ts:22-31`) although the fingerprint does (`fingerprint.ts:27`); cross-provider report diffs are currently indistinguishable.
- License header placement is inconsistent in Wave 1 files (`fingerprint.ts:14` and `sandbox.ts:6` put it inside the docblock; most others put it on line 1). Cosmetic, but worth one sweep.
