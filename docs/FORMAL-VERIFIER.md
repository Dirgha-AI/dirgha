# Formal verifier

<!-- evidence: src/cli/subcommands/__tests__/formal.test.ts -->

`dirgha formal` is a small formal-verification loop: it turns a fixture spec
describing a state-machine, permission or concurrency property into a Lean
theorem stub and proof attempt, runs the proof when a Lean toolchain is
available, and drafts counterexample fixes for explicit human approval.

**Status:** implemented slice. Lean is an optional external toolchain: if it is
not installed the check reports `unavailable` and exits non-zero. A draft fix
is generated in an isolated git worktree, never committed, never pushed, and
only applied to a repository after an explicit approved record matches the
artifact target and patch digest.

## Honest statuses

Every check or counterexample artifact reports exactly one status:

| Status | Meaning | Exit code |
|---|---|---|
| `verified` | Lean accepted the proof (exit 0, no `sorry`/`admit`, no error output), or finite model exploration found no reachable forbidden state | `0` |
| `unverified` | Lean failed/errored/timed out, the proof still contains `sorry`/`admit`, or a counterexample violates the property | `1` |
| `unavailable` | No Lean binary was found on `PATH`, or no isolated worktree / counterexample data was available | `3` |

`unavailable` is never treated as a pass. Toolchain detection only stats files
on `PATH` (and checks execute permission) without spawning any binary; the
runner is invoked only when a toolchain is actually present. Usage and invalid
input errors exit `2`.

## Task spec format

A task spec is JSON with kind `dirgha.formal-task.v1`:

```json
{
  "kind": "dirgha.formal-task.v1",
  "id": "lock-mutual-exclusion",
  "title": "Mutual exclusion lock",
  "property": {
    "kind": "concurrency",
    "name": "mutual_exclusion",
    "description": "The lock never reaches the error state while held"
  },
  "lean": {
    "imports": ["Init"],
    "proposition": "∀ (n : Nat), n = n",
    "proof": "intro n\nrfl"
  },
  "model": {
    "initial": "idle",
    "transitions": [{ "from": "idle", "to": "locked", "label": "acquire" }],
    "forbiddenStates": ["error"]
  },
  "counterexample": {
    "summary": "fixture-provided violation",
    "trace": ["step 1", "step 2"]
  },
  "fix": {
    "summary": "Reject a second acquire while held",
    "files": { "lock.ts": "export class Lock {}\n" }
  }
}
```

- `property.kind` is one of `state_machine`, `permission`, `concurrency`.
- `lean` is optional. `proposition` or `theorem` supplies the theorem; when
  omitted a kind-shaped default proposition is generated. `proof` defaults to
  `sorry`, which is intentionally never accepted as verified.
- `model` is an optional finite state machine with forbidden states. The
  deterministic checker does breadth-first exploration and returns the shortest
  trace to a reachable forbidden state.
- `counterexample` is an optional fixture-provided trace; it takes precedence
  over model checking.
- `fix` supplies complete relative files and/or a unified diff patch. A fix is
  only drafted when the spec is unverified.

Runnable examples live in `examples/formal/`.

## CLI

```bash
# Render the theorem stub + proof attempt and run lean when available.
dirgha formal check --file examples/formal/proves-permission.json --json

# Evaluate a finite model or fixture counterexample, write the artifact, and
# draft a fix patch in an isolated worktree (approval pending, no push).
dirgha formal counterexample \
  --file examples/formal/counterexample-concurrency.json \
  --repo . --json --out counterexample.json

# Apply the draft patch only with an explicit matching approval record.
dirgha formal apply \
  --artifact counterexample.json \
  --approval approval.json --repo . --json
```

`check` accepts `--timeout-ms <n>` (default `30000`) and `--out <file>`.
`counterexample` accepts `--keep-worktree` to inspect the isolated draft
worktree; otherwise the worktree is removed after the patch is captured.

## Counterexample draft and approval gate

For an unverified spec with a `fix`, `formal counterexample`:

1. Creates a detached git worktree under the system temp directory from the
   repository `HEAD`.
2. Applies `fix.files` and/or `fix.patch` inside that isolated worktree only.
3. Stages inside the worktree and captures `git diff --cached` as a unified
   patch, recording its SHA-256 and base commit.
4. Removes the worktree (unless `--keep-worktree`) and leaves the source
   repository untouched.
5. Emits an artifact with `draftFix.status: "draft"`,
   `draftFix.approval: { required: true, status: "pending", tool: "formal.apply_fix", target }`
   and `autoPushed: false`.

`formal apply` refuses unless the approval JSON has:

```json
{
  "status": "approved",
  "tool": "formal.apply_fix",
  "target": "<draftFix.approval.target>",
  "approvalId": "approval-1",
  "decidedBy": "human"
}
```

It also rejects a mismatched tool/target and a tampered patch whose digest no
longer matches `patchSha256`. On approval it applies the patch to the working
tree with `git apply` and returns `autoPushed: false`; it never commits, tags or
pushes. Rejection, pending and failed cases leave the repository unchanged.

## Limits

- The Lean adapter renders files and parses the runner outcome; it does not
  install Lean or fetch dependencies.
- The deterministic counterexample checker is a finite-state reachability
  search over `model.forbiddenStates`, not a general model checker.
- Approval records are local JSON artifacts; wiring them into a control-plane
  approval store is future work.
