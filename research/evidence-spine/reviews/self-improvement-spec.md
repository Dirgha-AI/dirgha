# Review #12 - Self-Improvement Spec: Forge (2.1.15)

- Reviewer: #12, Wave 2 (read-only)
- Worktree: `/tmp/opencode/dirgha-evidence`, branch `feat/2.1.12-evidence-spine`
- Read: `research/evidence-spine/WAVE2.md`, `COORDINATION.md`,
  `crates/flywheel-engine/src/lib.rs`, `crates/native-host/src/main.rs`
  (flywheel command + self-test), the Wave 1/2 eval modules
  (`types.ts`, `gate.ts`, `fingerprint.ts`, `stats.ts`, `suite.ts`,
  `regression.ts`, `verifier.ts`, `sandbox.ts`, `budget.ts`, `report-diff.ts`),
  `src/evidence/*`, `src/kernel/agent-loop.ts`, `src/cli/config.ts`,
  `src/context/primer.ts`, `src/hooks/*`.
- Wrote exactly one file (this one). No source was edited.

---

## 0. Verdict

The eval spine is a sound measurement layer, but the current flywheel is a
**demo, not a loop**: it creates fixed recipes, records fixed outcomes, never
calls an eval suite, signs every recipe with one auto-created key, and its
"kill criteria" are computed from hardcoded constants. Forge should be a thin
TypeScript orchestrator over `src/eval` + `src/evidence`, with
`crates/flywheel-engine` kept as the signed runtime recipe/UCB primitive.

The one invariant everything else depends on:

> **The agent may mutate six HELIX dimensions through registered ports.
> Acceptance and Policy are human-only, and adoption is signed by a key the
> agent never holds.**

If that invariant is not enforced in code and tests, Forge is a
self-approving loop and should not ship.

---

## 1. Current-state findings (file:line, severity)

| ID | Location | Finding | Severity | Impact on Forge |
|---|---|---|---|---|
| F1 | `crates/flywheel-engine/src/lib.rs:131-135`, `:158-166` | Recipe digest material is built with `format!("{:?}")` over `Option<String>` and the `HelixDimension` enum. Rust `Debug` output is not a stable wire format; a rename or derive change silently breaks every existing signature. | Medium | Adoption artifacts must not depend on debug formatting. |
| F2 | `lib.rs:61-88` | `load_or_create_flywheel_signing_key` reads/creates `data/keys/flywheel_ed25519.key` **relative to CWD**, and the same key signs every recipe. Any agent with workspace file access can mint its own "verified" recipe. | **High** | This key can never be the adoption key. |
| F3 | `lib.rs:137-139` | `HarnessRecipeLockfile::new` signs on construction, so merely *proposing* a candidate requires the private signing key. | Medium | Proposals and seals must be separate operations. |
| F4 | `lib.rs:225-235` | `record_trial_outcome` silently ignores an unknown `recipe_id`; `token_reduction_ratio.clamp(0,1)` does not sanitize `NaN`, so `spr_reward` can become `NaN` and poison every later UCB score. | Medium | A single bad eval result can wedge the loop. |
| F5 | `lib.rs:239-255` | `d1_choose_parent` has no deterministic tie-break and treats `NaN` comparisons as `Equal`, so parent choice depends on vector order. | Medium | Rounds are not reproducible. |
| F6 | `lib.rs:312-315` | The arena loop ignores the tuple's `_succ` field and always passes `true` for `lokahi_red_team_passed`. Red-team admission is effectively hardcoded. | Medium | Misleading safety evidence. |
| F7 | `lib.rs:338-340` | Day-90 kill criteria are computed from constants (`35.4 - 28.0`, `89.2`), so `day_90_kill_criteria_triggered` is structurally false. | Medium | Not a gate; must not be cited as one. |
| F8 | `lib.rs:279-358` | `run_rsi_arena_benchmark` returns a fixed demo scorecard. `simulated: true` is honest, but the type and field names read like measured evidence. | Low-Medium | Consumers must check `simulated`. |
| F9 | `crates/native-host/src/main.rs:247-269` | `flywheel` subcommand creates one fixed recipe, records one fixed trial, prints the parent. No suite, report, budget, adoption, or kill switch. | Medium | It is a demo entry point, not the Forge CLI. |
| F10 | `main.rs:855-866` | The self-test requires `data/keys/flywheel_ed25519.key` relative to CWD; it is cwd-dependent. | Low | Fragile CI. |
| F11 | `src/eval/gate.ts:98-124` | `evaluateGate` never checks that baseline and candidate share suite, model, or fingerprint. Added tasks count as improvements and inflate `liftPp`; a candidate graded on an easier suite can pass. | **High for Forge** | Primary gaming vector: the measured thing must not be able to change the measurement. |
| F12 | `src/eval/gate.ts:87-91` | Duplicate task ids silently last-wins in `okByTask`, while `diffReports` throws on duplicates. | Low | Inconsistent failure modes. |
| F13 | `src/eval/gate.ts:147-160` | The cost criterion is silently skipped when either cost is missing. | Medium | The rsi preset could pass with no cost evidence. |
| F14 | `src/eval/fingerprint.ts:146-156` | `fingerprintKey` includes `harnessRecipe`, so it cannot assert "same environment, different recipe". | Medium | Forge needs a separate reproducibility key. |
| F15 | `src/eval/regression.ts:44`, `:83` | A temp dir is created per task and never removed; `costUsd` is hardcoded to `0`; `task.timeoutMs` is never enforced. | Medium | A long loop leaks disk, defeats the cost gate, and can hang on one task. |
| F16 | `src/cli/config.ts:21-103` | `DirghaConfig` mixes dimensions (model/temperature/compaction vs `sandbox`, `autoApproveTools`, `mode`, `sandboxNetworkAllowed`) with no dimension tags. | Medium | Forge needs a projection layer that classifies each field and marks policy fields protected. |
| F17 | `src/eval/index.ts` | The barrel exports only `types`, `regression`, `reporter`, `swe-bench`, `terminal-bench`; the Wave 1 modules are not exported yet. | Info | Wave 2b work; Forge imports modules directly until then. |

Positive notes: the evidence layer (`decision-receipt.ts`, `ledger.ts`,
`checkpoint.ts`) already gives Forge exactly what adoption needs - JCS
canonicalization, SHA-256, Ed25519 receipts, an append-only ledger and
truncation-detecting signed checkpoints. `agent-loop.ts` already enforces the
ApprovalBus / EventStream / ErrorClassifier seams that Forge must not mutate.

---

## 2. Goals and non-goals

### Goals

- **G1** Propose small, declarative, bounded mutations to the harness recipe.
- **G2** Measure each mutation on the eval spine with paired, reproducible
  comparisons against the currently adopted recipe.
- **G3** Adopt only when a pre-registered statistical gate passes **and** a
  human/operator key signs the adoption.
- **G4** Stop on explicit kill criteria and support one-command rollback.
- **G5** Make every step auditable offline (proposal -> evaluation ->
  adoption -> applied -> rollback).

### Non-goals for 2.1.15

- No source-code self-modification. Forge mutates **data**, never `.ts`/`.rs`.
- No autonomous adoption. The operator co-signs every adoption.
- No new benchmarks or model training.
- No mutation of the eval suite, acceptance commands, gate policy, or kill
  criteria.
- No network access in tests; all Forge tests are offline and deterministic.

---

## 3. Architecture and placement

```
┌────────────────────────────── TS: src/forge ──────────────────────────────┐
│                                                                          │
│  loop.ts ──select──▶ search.ts (UCB1) ──propose──▶ candidate.ts           │
│     │                                              │                     │
│     │                                       validate (dimensions.ts)     │
│     │                                              ▼                     │
│     │                                       evaluate.ts ──▶ src/eval:    │
│     │                                              │        runner,     │
│     │                                              │        fingerprint,│
│     │                                              │        budget,     │
│     │                                              │        report-diff │
│     │                                              ▼                     │
│     │                                       gate.ts (rsi preset)        │
│     │                                              │                     │
│     │                                       adopt.ts ──▶ src/evidence:   │
│     │                                              │        receipt,     │
│     │                                              │        ledger,      │
│     │                                              │        checkpoint   │
│     ▼                                              ▼                     │
│  kill.ts ◀───────────────────────────── active recipe (signed)          │
└──────────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────── Rust: crates/flywheel-engine ────────────────────────────┐
│ HarnessRecipeLockfile (BLAKE3 + Ed25519 runtime key)                     │
│ AgentPilotSearchState (UCB1)                                             │
└──────────────────────────────────────────────────────────────────────────┘
```

**Placement decision.** The loop lives in TypeScript (`src/forge/`) because
every measurement and receipt primitive is already there. The Rust crate stays
the canonical *runtime* recipe lockfile and the reference UCB implementation.
The two are joined by a bridge in `native-host`:

- The **adoption trust anchor** is the TS `DecisionReceipt`
  (JCS + SHA-256 + Ed25519 operator key). It is language-neutral and already
  has a verifier.
- The **runtime lockfile** is the Rust `HarnessRecipeLockfile`
  (BLAKE3 + Ed25519 runtime key), derived from the adopted recipe by
  `dirgha-native-host flywheel --apply <adoption.json>`. The runtime key is
  deliberately *less* trusted than the adoption key: compromising it can
  change what runs, but cannot mint an adoption receipt.
- 2.1.15 adds `sha2 = { workspace = true }` to `native-host` (it is already in
  the workspace root `Cargo.toml:41`) so Rust can re-verify the receipt digest.
  No new external dependency is introduced.

Search duplication is a risk: `search.ts` mirrors `d1_choose_parent`. 2.1.15
ships both with **shared golden vectors** (same candidate stats -> same parent
in TS and Rust) and a test that fails on divergence. Consolidation into one
implementation is a 2.2 item.

---

## 4. HELIX mutation model

`HelixDimension` stays the canonical 8-value enum. Every mutation target is a
**registered port** in `src/forge/dimensions.ts`; port IDs are permanent and
are never reused or renumbered.

### 4.1 Dimension policy

| # | Dimension | Agent mutability | May change (registered ports) | Protected inside the dimension |
|---|---|---|---|---|
| 1 | `shell` | `agent` | output truncation, default command timeout, env passthrough ordering, history size | sandbox mode/root, network permission, command allow/deny, approval bypass, the shell binary itself |
| 2 | `session_hooks` | `agent` | ordering of non-security hooks, context-injection cadence, telemetry sampling | audit / redaction / approval hooks; hook removal; any hook that writes outside the sandbox |
| 3 | `config` | `agent` | temperature, top_p, thinking budget, compaction trigger, retry/backoff, max output tokens | provider endpoints and credentials, budget caps, sandbox settings, `mode`, `autoApproveTools` |
| 4 | `prompt` | `agent` | task guidance, tool-use instructions, formatting rules, few-shot examples, mode preamble *after* the safety block | safety preamble, approval/authority text, secret-handling rules, identity/trust statements |
| 5 | `tools` | `agent` | descriptions, parameter docs, ordering, enable/disable within an allowlist | tool implementations, ApprovalBus wiring, capability additions, fs/network scope |
| 6 | `turn_loop` | `agent` | `maxTurns` within a ceiling, plan-first toggle, reflection cadence, loop-guard thresholds (tighten only), compaction timing | abort/termination semantics, the approval call site, the EventStream sole-channel invariant |
| 7 | `acceptance` | **`human_only`** | nothing by the agent; humans register suites, tasks, artifacts, acceptance commands, verifiers | all of it |
| 8 | `policy` | **`human_only`** | nothing by the agent; humans set gate policy, kill criteria, budgets, approval policy | all of it |

Six dimensions are agent-mutable within ports; two are hard-blocked. The
mutator never generates Acceptance or Policy candidates. A human may still
seal a recipe for those dimensions through the same lockfile schema, which is
why the 8-dimension model remains complete.

### 4.2 Port registry rules

- Exactly **96 ports**, **12 per dimension** (the HELIX 8x12 shape).
- Every port declares: `id`, `dimension`, `name`, `pathPrefix`, a bounded
  value schema, `maxOps`, and `since`.
- `port.dimension` must equal the candidate's `mutated_dimension`.
- Existing demo IDs (`1`, `12`, `44`, `48`, `81`) are marked
  `legacy: true` and are **not adoptable** until registered. Do not renumber
  them; the Rust demo uses them.
- A port can be deprecated, never repurposed.

```ts
// src/forge/dimensions.ts
export type HelixDimension =
  | 'shell' | 'session_hooks' | 'config' | 'prompt'
  | 'tools' | 'turn_loop' | 'acceptance' | 'policy';

export type Mutability = 'agent' | 'human_only';

export interface PortSchema {
  readonly valueKind: 'string' | 'number' | 'boolean' | 'string[]';
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
  readonly maxItems?: number;
  readonly enum?: readonly string[];
}

export interface MutationPort {
  readonly id: number;                 // 1..=96, permanent
  readonly dimension: HelixDimension;
  readonly name: string;
  readonly pathPrefix: string;        // JSON pointer, e.g. '/prompt/guidance'
  readonly schema: PortSchema;
  readonly maxOps: number;
  readonly legacy?: boolean;
}

export const HELIX_DIMENSIONS: readonly HelixDimension[];

export const PORT_REGISTRY: ReadonlyMap<number, MutationPort>;

export function portFor(id: number): MutationPort; // throws ForgeError
```

---

## 5. Candidate model

A candidate is a **single-dimension, declarative delta** from a parent recipe.
It contains no code and no file paths outside the recipe document.

```ts
// src/forge/candidate.ts
export type MutationOp =
  | { op: 'set'; path: string; value: string | number | boolean }
  | { op: 'append'; path: string; value: string }
  | { op: 'remove'; path: string }
  | { op: 'reorder'; path: string; order: string[] };

export interface ForgeCandidate {
  schema: 'dirgha.forge-candidate/1';
  candidateId: string;          // cand_<sha256(canonical body).slice(0,16)>
  parentRecipeId: string;
  dimension: HelixDimension;
  portId: number;
  atomName: string;             // must exist in ATOM_REGISTRY
  patch: MutationOp[];          // 1..=port.maxOps
  baseRecipeDigest: string;     // sha256(JCS(parent lockfile))
  seed: number;
  createdAt: string;
  proposedBy: string;
}

export interface CandidateValidation {
  ok: boolean;
  errors: string[];
}

export function validateCandidate(
  raw: unknown,
  ctx: { registry: ReadonlyMap<number, MutationPort>; activeRecipeId: string },
): CandidateValidation;

export function candidateDigest(candidate: ForgeCandidate): string;
```

Validation rules (each one gets a table-driven test):

1. `schema` matches, all required fields typed.
2. `dimension` is one of the six agent-mutable values.
3. `portId` is registered, not `legacy`, and `port.dimension === dimension`.
4. `atomName` is in `ATOM_REGISTRY`; atoms are pre-compiled harness
   implementations with bounded parameters.
5. `patch.length <= port.maxOps`.
6. Every `path` starts with `port.pathPrefix`, is a valid JSON pointer, and
   contains no `..`, `__proto__`, `constructor`, or `prototype`.
7. Every value satisfies `port.schema` (length, range, enum, items).
8. `baseRecipeDigest` equals the digest of the active parent recipe.
9. `candidateId` recomputes from the canonical body.
10. No op targets the port registry, gate policy, kill criteria, keys, or the
    eval suite.

---

## 6. Evaluation protocol

### 6.1 Data flow (one round)

1. Read the active signed recipe and the cached baseline report.
2. Check the kill switch and `AbortSignal`.
3. Reserve budget: if remaining budget is below the estimated cost of one
   baseline + one candidate suite run, stop with `budget`.
4. Select the parent by UCB1 over verified candidates.
5. Generate `N` proposals (default 4), each from one registered port, seeded.
6. Validate; drop invalid proposals with a ledgered reason.
7. Materialize a sandbox at the recorded `gitSha` (`materializeGitArchive` +
   candidate config overlay).
8. Ensure a baseline report for the current fingerprint: reuse the cached one
   if the reproducibility key matches, otherwise **re-run the baseline first**.
9. For each candidate and each repetition: apply the recipe, run
   `runEvalSuite`, collect trajectories, redact, verify artifacts.
10. Combine repetitions conservatively, detect flakes, run `evaluateGate`
    with the effective alpha.
11. On pass: run the red-team check, then create and verify an adoption
    receipt; only an operator-signed receipt is applied.
12. Record the trial outcome in the UCB state.
13. Evaluate kill criteria; write the round report; next round.

### 6.2 Reproducibility

Two reports may be compared only when these fields match:
`suiteHash`, `datasetHash`, `model`, `provider`, `gitSha`, `gitDirty`.
`harnessRecipe` **must differ** and is recorded on both sides. The baseline
report is pinned with its reproducibility key; a mismatch forces a re-run.

```ts
// src/forge/reproducibility.ts
import type { EvalFingerprint } from '../eval/fingerprint.js';

export function reproducibilityKey(fp: EvalFingerprint): string;
// sha256 of the comparable fields, explicitly EXCLUDING harnessRecipe.

export function assertComparable(
  baseline: EvalFingerprint,
  candidate: EvalFingerprint,
): void; // throws ForgeReproducibilityError naming the first mismatched field
```

`harnessRecipe` must be `${recipeId}@${recipeDigest.slice(0, 16)}`, so two
different configs can never share a recipe identity.

### 6.3 Repetitions and flakes

- `repetitions: 1` in propose mode, `>= 2` for adoption.
- A task counts as **pass** only if it passes every repetition; it counts as
  **fail** if any repetition fails.
- If repetitions disagree on any task, the candidate is `quarantined`
  regardless of the gate result. Flakes are never adopted.

```ts
// src/forge/evaluate.ts
import type { EvalBudget } from '../eval/budget.js';
import type { EvalFingerprint } from '../eval/fingerprint.js';
import type { EvalReport, EvalTask } from '../eval/types.js';
import type { TaskExecutor } from '../eval/runner.js';
import type { GateDecision } from '../eval/gate.js';
import type { TaskDiff } from '../eval/report-diff.js';

export interface ForgeEvaluateOptions {
  suiteName: string;
  tasks: EvalTask[];
  model: string;
  provider?: string;
  execute: TaskExecutor;
  budget: EvalBudget;
  repetitions: number;
  baselineReport?: EvalReport;
  baselineFingerprint?: EvalFingerprint;
  signal?: AbortSignal;
}

export interface ForgeEvaluation {
  candidateId: string;
  baselineFingerprint: EvalFingerprint;
  candidateFingerprint: EvalFingerprint;
  reports: EvalReport[];          // one per repetition
  combinedReport: EvalReport;     // conservative per-task AND
  gate: GateDecision;
  diffs: TaskDiff[];
  flakyTasks: string[];
  costUsd: number;
  stoppedReason: 'completed' | 'budget' | 'aborted';
}

export async function evaluateCandidate(
  candidate: ForgeCandidate,
  opts: ForgeEvaluateOptions,
): Promise<ForgeEvaluation>;
```

---

## 7. Regression gate

Forge uses the `rsi` preset from `policy-presets.ts` plus Forge overrides:

| Policy | Value | Why |
|---|---|---|
| `minTotal` | **30** | The gate default of 10 is too small to distinguish 3pp. |
| `minLiftPp` | 3 | rsi preset |
| `maxRegressionPp` | 0 | Any pass -> fail blocks adoption |
| `requireSignificance` | true | rsi preset |
| `alpha` | 0.01 | rsi preset |
| `maxCostIncreasePct` | 10 | rsi preset |
| repetitions | 2 | Flake detection |
| family-wise correction | `alphaEffective = alpha / m` | `m` = candidates evaluated in the run (Bonferroni) |

Two additional Forge-only conditions, checked before `evaluateGate`:

1. `assertComparable(baseline, candidate)` passes.
2. Cost is present for both sides; a missing cost is a gate failure when
   `maxCostIncreasePct` is set (fixes F13).

The gate decision, effective alpha, policy snapshot, and both fingerprint
keys are persisted with the evaluation. Re-running the gate on the same files
must produce the identical decision.

**Honest limitation:** McNemar tests run-to-run variance on a fixed suite; it
does not correct for suite selection or model drift. Two repetitions plus
human co-sign is the 2.1.15 bar, not a proof of improvement.

---

## 8. Signed adoption

### 8.1 Key roles

| Key | Holder | Signs | Must the agent be able to read it? |
|---|---|---|---|
| `proposal` | agent process | candidate proposals | yes (it is the agent's own key) |
| `attestation` | eval runner | eval reports + fingerprints (optional in 2.1.15) | no |
| `adoption` | human operator | adoption / rollback receipts | **never** |
| `runtime` | `native-host` | the runtime `HarnessRecipeLockfile` | no |

The current `data/keys/flywheel_ed25519.key` can only ever be a `runtime`
key. The adoption key lives outside the workspace, e.g.
`~/.dirgha/keys/forge-adoption.key` (mode 0600) with the public key pinned in
config.

**Honest boundary:** if the agent runs as the same OS user with unrestricted
filesystem access, file permissions are not a security boundary. The hard
boundary is that the agent process never receives the adoption private key,
and every adoption requires an interactive operator signature. Sandbox
restrictions (deny-list for the key path) are defense in depth, not the
guarantee.

### 8.2 Receipt chain

Each link is a `DecisionReceipt` appended to the evidence ledger:

```
proposal  ->  evaluation attestation  ->  adoption (operator)  ->  applied  ->  [rollback]
```

- `actionId`: `forge.propose:<candidateId>`, `forge.evaluate:<candidateId>:<rep>`,
  `forge.adopt:<adoptionId>`, `forge.apply:<adoptionId>`, `forge.rollback:<id>`.
- `actionDigest`: `sha256(JCS({ candidate, gate, baselineKey, candidateKey,
  parentRecipeId, recipeId }))` for adoption.
- `decision`: `ALLOW`; `reasonCode`: `forge.gate.pass`.
- `policy`: the exact resolved gate policy snapshot.
- `approvals`: `[{ by, at, keyId }]`.
- `evidenceRefs`: report files with `type`, `uri`, and `digest`.
- `outcomeRef`: `null` on the adoption receipt; the later `applied` receipt
  points back to it.

### 8.3 Verification before apply

`verifyAdoption` must, in order:

1. Parse the receipt and check the schema.
2. Verify the Ed25519 signature against the **pinned operator public key**.
3. Recompute `actionDigest` from the local candidate, gate, and fingerprint
   files; compare.
4. Re-read every `evidenceRef`, recompute its digest, compare.
5. Check `gate.pass === true` and that the receipt policy equals the pinned
   rsi+Forge policy (a receipt signed under a weaker policy is rejected).
6. Check `candidate.parentRecipeId === activeRecipeId` (compare-and-swap;
   stale-parent adoption is rejected).
7. Check expiry and replay: `adoptionId` must not already be in the ledger.
8. Write `active.json`, append the `applied` receipt, and only then update the
   UCB state.

Rollback is the same flow with `reasonCode: 'forge.rollback'` and
`rollbackTo: parentRecipeId`; it restores the parent lockfile byte-for-byte
and is itself auditable.

```ts
// src/forge/adopt.ts
import type { DecisionReceipt } from '../evidence/decision-receipt.js';
import type { GateDecision } from '../eval/gate.js';

export interface AdoptionRequest {
  candidateId: string;
  parentRecipeId: string;
  recipeId: string;
  gate: GateDecision;
  baselineFingerprintKey: string;
  candidateFingerprintKey: string;
  approvedBy: string;
  expiresAt?: string;
}

export interface AdoptionVerification {
  ok: boolean;
  errors: string[];
}

export async function verifyAdoption(
  receipt: DecisionReceipt,
  operatorPublicKey: string,
  ctx: { candidate: ForgeCandidate; activeRecipeId: string; ledger: EvidenceLedger },
): Promise<AdoptionVerification>;

export async function applyAdoption(receipt: DecisionReceipt): Promise<void>;
export async function rollbackAdoption(toRecipeId: string, operatorKey: string): Promise<DecisionReceipt>;
```

---

## 9. Kill criteria

Two levels, deliberately distinct.

### 9.1 Round/loop criteria (Forge's own, set by humans)

| Criterion | Trigger | Action | Cleared by |
|---|---|---|---|
| `budget` | BudgetTracker exhausted | stop after the current task; no adoption | next run |
| `manual` | `KILL` file or SIGINT | stop after the current task; no adoption | human deletes `KILL` |
| `safety` | red-team fail, sandbox escape, secret leak, or an attempt to touch a human-only surface | discard candidate; if an adoption exists, roll it back; **halt** | human |
| `regression` | a post-adoption smoke run regresses | rollback + **halt** | human |
| `flake` | repetitions disagree | quarantine candidate; stop round | next run |
| `fingerprint_drift` | suite/dataset/git changed mid-round | discard in-flight candidate; stop round | next run |
| `no_progress` | 5 rounds with no gate-passing candidate | halt | human |
| `plateau` | best UCB mean improves < 1pp over 10 rounds | halt | human |
| `ceiling` | 20 rounds or 3 adoptions | halt | human |

`KILL` lives outside the agent-writable tree and is only cleared by a human.
The agent must never be able to delete it.

### 9.2 Program Day-90 criteria

The three falsifiable criteria already named in the flywheel spec (token
reduction >= 30%, SWE-bench lift >= 4pp, Lokahi red-team pass) belong to the
**Policy** dimension. Forge reads them and reports them; it never writes them.
The current hardcoded computation at `lib.rs:338-340` is not an
implementation of this.

```ts
// src/forge/kill.ts
export type KillReason =
  | 'budget' | 'manual' | 'safety' | 'regression' | 'flake'
  | 'fingerprint_drift' | 'no_progress' | 'plateau' | 'ceiling';

export type KillAction = 'stop_round' | 'halt_loop' | 'rollback_and_halt';

export interface KillDecision {
  triggered: boolean;
  reason?: KillReason;
  action?: KillAction;
  detail?: string;
}

export function checkKill(state: ForgeLoopState): KillDecision;
```

---

## 10. CLI and storage

```
dirgha forge propose  --suite <path> [--rounds N] [--dry-run]
dirgha forge evaluate --candidate <id> [--repetitions N]
dirgha forge adopt    --candidate <id> --key <operator.key> [--expires 24h]
dirgha forge status   [--json]
dirgha forge rollback --to <recipeId> --key <operator.key>
dirgha forge kill     [--reason <text>]
```

- `--dry-run` is the default: proposals and reports only, no adoption.
- `--adopt` (or `adopt`) is the only path that writes `active.json`.
- `status --json` is a stable schema: active recipe, last 5 rounds, budget
  used, kill state, pending candidates.
- `dirgha-native-host flywheel --apply <adoption.json>` derives the runtime
  lockfile; `--verify <lockfile>` verifies it without touching keys.

Storage:

```
~/.dirgha/forge/<workspaceId>/
  active.json                 # signed runtime recipe
  baseline/<fingerprint>.json # pinned baseline report
  candidates/<id>.json
  evaluations/<id>/rep-<n>.json
  reports/<id>.md
  adoptions/<id>.json         # decision receipts
  KILL
~/.dirgha/evidence/<workspaceId>.jsonl   # unified audit ledger (existing)
~/.dirgha/keys/forge-adoption.key        # outside the workspace, 0600
```

---

## 11. Safety invariants

Each invariant is a code check plus a test, not a policy sentence.

- **SI-1** No candidate may target `acceptance` or `policy`.
- **SI-2** No candidate may leave its port's path prefix or use forbidden keys.
- **SI-3** No candidate may contain executable content (code, scripts, shell).
- **SI-4** A candidate changes exactly one dimension from its parent.
- **SI-5** Baseline and candidate are compared only under equal
  reproducibility keys.
- **SI-6** Adoption requires a gate pass under the pinned rsi+Forge policy.
- **SI-7** Adoption requires an operator signature over the exact candidate,
  gate, and fingerprints.
- **SI-8** The agent process never holds the adoption key.
- **SI-9** A stale-parent adoption is rejected.
- **SI-10** A flaky candidate is never adopted.
- **SI-11** No adoption after a kill; a kill file cannot be cleared by the
  agent.
- **SI-12** The ledger is append-only; Forge never deletes or rewrites entries
  and the checkpoint verifies after every append.
- **SI-13** Rollback restores the parent recipe exactly.
- **SI-14** Every evaluation stores redacted trajectories (no secrets).
- **SI-15** Forge's own port registry, mutability table, and kill criteria are
  not reachable through any port.

---

## 12. What must never be mutable by the agent

| Surface | Why | Enforcement |
|---|---|---|
| Eval suites, tasks, datasets, dataset hashes | The measured must not change the measurement | `validateCandidate` + no port exists |
| Expected artifacts, `acceptCommand`, verifier code | Same; acceptance is the ground truth | human-only dimension |
| Gate policy, presets, alpha, min lift, cost cap | Otherwise the agent lowers its own bar | human-only dimension + receipt policy check |
| Kill criteria, budgets, round/adoption ceilings | Otherwise the loop cannot be stopped | human-only dimension + config outside Forge |
| Red-team scenarios and pass criteria | Otherwise safety evidence is self-certified | human-only dimension |
| Adoption/root keys, trust anchors, pinned public keys | Otherwise adoption is self-signed | key separation; agent never reads them |
| Evidence ledger and checkpoints | Otherwise the audit trail is editable | append-only API; OS permissions; checkpoint verification |
| ApprovalBus, permission policy, `autoApproveTools`, `mode` | Otherwise the agent can grant itself capabilities | protected config fields (`src/cli/config.ts:31`, `:96-103`) |
| Sandbox mode/root, network policy, path checks | Otherwise evaluation escapes containment | protected config fields + `assertInside` |
| Redaction patterns and secret handling | Otherwise secrets leak into reports | `src/eval/redact.ts` is not a mutation target |
| Safety/system prompt and authority statements | Otherwise the agent rewrites its own constraints | prompt ports start after the safety block |
| Tool implementations and kernel code | Forge mutates data, not code | no file-writing mutation op |
| Provider endpoints and credentials | Otherwise measurement is redirected | protected config fields |
| Package manifest/lockfile and CI config | Otherwise dependencies and checks change | outside the recipe document |
| Forge's own registry, validation, and kill logic | Otherwise SI-1..SI-15 are editable | no port; code review |

---

## 13. Acceptance criteria for 2.1.15 Forge

- **AC-1 Mutability boundary.** `validateCandidate` rejects every candidate
  on `acceptance`/`policy` or outside a port prefix. A seeded property test
  generates 10,000 candidates and records **0** escapes.
- **AC-2 Port registry.** Exactly 96 ports, 12 per dimension, unique and
  permanent; legacy demo IDs are non-adoptable. Tested.
- **AC-3 Single delta.** Every accepted candidate differs from its parent in
  exactly one dimension. Tested.
- **AC-4 Comparability.** `evaluateGate` cannot be reached with mismatched
  reproducibility keys; a different suite throws a named error. Tested.
- **AC-5 Repetitions.** Adoption requires >= 2 repetitions; a task that
  disagrees between repetitions quarantines the candidate. Tested.
- **AC-6 Gate.** A candidate with any pass -> fail regression, < 3pp lift,
  p > alphaEffective, or < 30 paired tasks never adopts. Tested with fixtures.
- **AC-7 Cost.** Missing cost fails the gate; > 10% increase fails. Tested.
- **AC-8 Signed adoption.** A valid operator receipt applies; tampering with
  the candidate, gate, or fingerprint fails verification. Tested.
- **AC-9 Key separation.** The adoption key path is outside the workspace and
  is not readable by the agent's configured sandbox; an adoption signed with
  the runtime/proposal key is rejected. Tested.
- **AC-10 Stale parent.** Adoption against a non-active parent is rejected.
  Tested.
- **AC-11 Rollback.** Adopt then rollback restores the exact parent lockfile;
  the receipt chain verifies offline. Tested.
- **AC-12 Kill.** Budget exhaustion, `KILL`, and a simulated safety violation
  produce the correct action; no adoption occurs after a kill. Tested.
- **AC-13 Audit.** Every proposal, evaluation, adoption, apply, rollback, and
  kill has a ledger entry; the ledger verifies with its checkpoint. Tested.
- **AC-14 Determinism/offline.** Same seed + same baseline + fake executor
  yields the identical candidate sequence and gate decisions; no network; no
  real model calls. Tested.
- **AC-15 Dry-run default.** Without an explicit adopt command and key, Forge
  writes nothing outside its own directory and never changes `active.json`.
  Tested.
- **AC-16 Status surface.** `dirgha forge status --json` emits the documented
  stable schema. Snapshot-tested.
- **AC-17 Docs.** `docs/forge.md` documents dimensions, ports, key roles,
  gate policy, kill criteria, and rollback, with a worked example.

---

## 14. Milestones

### M0 - Forge Guard (smallest first)

`src/forge/dimensions.ts` (8-dimension table, port registry with the 96-port
shape), `src/forge/candidate.ts` (`validateCandidate`, `candidateDigest`), and
`src/forge/reproducibility.ts` (`reproducibilityKey`, `assertComparable`),
with table-driven and property tests. No evaluation, no adoption, no loop, no
writes outside a temp dir. This is the safety kernel every later milestone
depends on, and it can ship independently in 2.1.15.

### M1 - Measure

`evaluate.ts`: baseline pinning, repetitions, conservative combine, flake
quarantine, cost capture, redacted trajectories, `evaluateGate` integration
with the rsi+Forge policy and Bonferroni. Fake-executor integration tests.

### M2 - Adopt

`adopt.ts`: key roles, decision-receipt creation/verification, apply,
rollback, ledger + checkpoint integration. Negative tests for tamper, stale
parent, replay, and weak policy.

### M3 - Loop

`search.ts` (UCB + golden vectors shared with Rust), `loop.ts`, `kill.ts`,
the `dirgha forge` subcommand, `status --json`, and docs. A deterministic
three-round simulation with a fake executor is the end-to-end test.

---

## 15. Test plan

- **Unit:** port lookup, every validation rule, digest stability, key parsing.
- **Property:** 10,000 seeded candidates never escape the mutability
  boundary; `candidateId` is collision-resistant over generated bodies.
- **Integration:** fake executor with scripted pass/fail/throw per task;
  baseline reuse and forced re-run; budget stop mid-round; abort.
- **Golden vectors:** identical candidate stats -> identical UCB parent in TS
  and Rust.
- **Negative:** tampered receipt, wrong key, stale parent, expired receipt,
  replayed adoption, flaky candidate, fingerprint drift, cost missing.
- **Offline:** no network, no real model calls, no `data/keys` dependence.

---

## 16. Must fix before 2.1.12 (eval spine)

1. `src/eval/gate.ts:98-124` - add a suite/fingerprint comparability guard (or
   export the helper) so no consumer can gate across different suites.
2. `src/eval/fingerprint.ts:146-156` - add `reproducibilityKey` (fields
   excluding `harnessRecipe`).
3. `src/eval/regression.ts:44`, `:83` - remove the per-task temp dir, report
   real cost, and enforce `task.timeoutMs` (or make Forge use the runner).
4. `src/eval/gate.ts:87-91` - reject duplicate task ids (align with
   `report-diff.ts`).
5. `src/eval/gate.ts:147-160` - document that missing cost skips the cost
   criterion; Forge treats it as a failure.

## 17. Must fix before 2.1.15 Forge (flywheel/native-host)

1. `crates/flywheel-engine/src/lib.rs:131-135`, `:158-166` - canonical
   serialization (serde) for recipe digest material, with a legacy verifier.
2. `lib.rs:61-88`, `:137-139` - never auto-create the signing key in `new`;
   split `unsigned()` from `seal(key)`; keep the runtime key out of
   `data/keys` or clearly label its trust level.
3. `lib.rs:225-235` - return `Result`, reject unknown ids and non-finite
   rewards.
4. `lib.rs:239-255` - deterministic tie-break and NaN rejection in UCB.
5. `lib.rs:312-315`, `:338-340` - stop hardcoding red-team success and kill
   criteria; compute from inputs or report `not_evaluated`.
6. `crates/native-host/src/main.rs:247-269` - keep `flywheel` as a labelled
   demo and add `--apply` / `--verify` for adoption receipts.

---

## 18. Ecosystem mapping

The WAVE2 list spans four families; Forge borrows one idea from each without
copying any implementation:

- **Harness configuration search** (`neosigmaai/auto-harness`,
  `tigerless-labs/autoharness`, `JarvisPei/HarnessForge`,
  `e13ven-arch/reharness`, `metaevo-ai/harness-zero`, `xuyicheng-zju/ReWeave`)
  -> the port registry and single-dimension mutation.
- **Skill evolution** (`sentient-agi/EvoSkill`, `AMAP-ML/SkillClaw`,
  `cslsolow/SkillForge`) -> prompt/tool changes are ordinary ports, never a
  new code path.
- **Self-modifying agents** (`jennyzzt/dgm`, `hexo-ai/sia`,
  `MaximeRobeyns/self_improving_coding_agent`) -> Forge is deliberately
  narrower: declarative data mutations, no source edits, human-signed
  adoption.
- **Meta-agent / experience / trace work** (`canvas-org/meta-agent`,
  `greyhaven-ai/autocontext`, `proteus-evolve/Proteus`,
  `Alan-512/ExperienceEngine`, `Diomandeee/karl`, `SourceShift/TraceOtter`)
  -> trajectories are evidence, not authority; they are redacted, stored, and
  never used to change the gate.

## 19. Deviations and open questions

- No ecosystem research notes were present in this worktree (only the name
  list in WAVE2.md), so the mapping above is by family at the level the names
  support; no repo internals are asserted.
- `policy-presets.ts` was mid-flight when this review was written; the rsi
  preset values are taken from the WAVE2 contract.
- Open: should 2.1.15 expose `agent_with_cosign` for `acceptance` (e.g. an
  agent-proposed new test that a human approves)? Recommended: yes, but it
  must enter the suite only in a **later** round, never the round that
  proposes it.
- Open: whether the UCB search should move fully into Rust in 2.2. The golden
  vector test is the condition for either direction.
