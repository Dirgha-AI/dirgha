# Subagent Isolation, Steer/Cancel, and Worktree Arena (MO3)

<!-- evidence: src/subagents/__tests__/arena.test.ts src/subagents/__tests__/isolation.test.ts -->

This slice adds an isolated execution layer for sub-agents in `src/subagents/`.
It covers four capabilities:

1. **Per-child workspace + environment isolation**
2. **Child lifecycle: parent cancellation, mid-run steering, report-back contract**
3. **Worktree arena with deterministic rubric-based winner selection**
4. **Explicit, approval-gated apply of the winner to the parent worktree**

## Workspace isolation (`src/subagents/workspace.ts`)

`createIsolatedWorkspace()` creates a private root outside the parent repository
(default: OS temp directory):

```
<root>/
  workspace/   git worktree (preferred) or temp copy of the source tree
  home/        private HOME for the child
  tmp/         private TMPDIR / TEMP / TMP
  sessions/    private session JSONL store
```

- **Git repositories:** a new worktree is checked out on a unique
  `subagent/<id>-<timestamp>-<rand>` branch from the source HEAD. The parent
  worktree is never touched.
- **Non-git directories (or fallback):** the source tree is copied to
  `workspace/` (excluding `.git`, `node_modules`, `.fleet`).
- `cleanup()` is idempotent: it removes the worktree, prunes the worktree
  registry, deletes the branch, and removes the whole private root.
- `collectWorkspaceDiff()` stages the child worktree and captures a diff
  against its fork-point commit, including untracked files, without touching
  the parent.

### Environment allowlist

`buildIsolatedEnvironment()` copies only an explicit allowlist
(`ISOLATED_ENV_ALLOWLIST`: `PATH`, locale, terminal, `USER`, `SHELL`, etc.)
and rejects anything matching `isSensitiveEnvKey()` (`*_API_KEY`, `*_SECRET`,
`*_TOKEN`, `*_PASSWORD`, provider-prefixed keys). It then sets:

- `HOME` → `<root>/home`
- `TMPDIR`, `TEMP`, `TMP` → `<root>/tmp`
- `PWD` → `<root>/workspace`

No parent credentials, SSH agent socket, `NODE_OPTIONS`, or arbitrary parent
variables cross the boundary.

### Tool and filesystem isolation

Each child gets its own `createToolExecutor()` rooted at `workspace/path`,
using the child environment and a scoped tool registry. Built-in file tools
enforce the workspace boundary via `isValidCwdPath`, so child A cannot read or
write the parent tree or a sibling workspace by path traversal or absolute
path. `shell` runs with `cwd` fixed to the child workspace and receives only
the child environment; the existing process-group kill on abort is wired
through the child's `AbortSignal`.

## Runtime lifecycle (`src/subagents/isolation.ts`)

`IsolatedSubagentRuntime` spawns children under a bounded concurrency cap
(default 3). Each `spawn()` returns an `IsolatedChildHandle`:

```ts
interface IsolatedChildHandle {
  readonly childId: string;
  readonly status: "pending" | "running" | "completed" | "failed" | "cancelled";
  readonly workspace: IsolatedWorkspace | undefined;
  steer(message: string): boolean;
  cancel(reason?: string): void;
  readonly report: Promise<IsolatedChildReport>;
}
```

### Report-back contract

Every child resolves `report` exactly once:

```ts
interface IsolatedChildReport {
  contractVersion: 1;
  childId: string;
  parentSessionId: string;
  status: "completed" | "failed" | "cancelled";
  output: string;            // last assistant text
  usage: UsageTotal;
  transcript: Message[];     // full child transcript, including steer messages
  stopReason: StopReason;
  sessionId: string;
  workspace: {
    path: string; root: string; kind: "git-worktree" | "temp-copy";
    branch?: string; repoRoot?: string; baseCommit?: string; cleaned: boolean;
  };
  steerDelivered: string[];
  error?: string;
  startedAt: number;
  completedAt: number;
}
```

### Cancel semantics

- `handle.cancel(reason)` aborts the child's controller, kills any running
  tool processes through the existing `AbortSignal` wiring, waits for the
  loop to exit, and always removes the child workspace (even if it was
  created with `retainWorkspace`).
- `runtime.cancelAll(reason)` cancels every live child and awaits all reports.
- Passing `parentSignal` to the runtime wires parent abort → `cancelAll()`.
  Cancelling the parent leaves no orphan processes or workspaces.
- `runtime.cleanupAll()` cancels live children and also removes retained
  workspaces from completed children.

### Mid-run steering

`handle.steer(message)` (or `runtime.steer(childId, message)`) queues a
non-empty message while the child is pending/running and returns `true`.
At the next turn boundary (`hooks.beforeTurn`), the runtime drains the queue,
appends `{ role: "user", content: "[steer] <message>" }` to the child's
history, persists it to the child session, and records it in
`report.steerDelivered`. Steering after the child is terminal returns `false`.
Messages queued while a tool is running are delivered before the following
model turn.

## Worktree arena (`src/subagents/arena.ts`)

`runArena({ runtime, task, variants, score?, signal? })` runs the same task in
N isolated child worktrees (each variant may override the prompt/system/model).

1. All candidates run in isolated workspaces with `retainWorkspace: true`.
2. Completed candidates' diffs are captured with `collectWorkspaceDiff()`.
3. The caller-provided `score` rubric (sync or async) assigns a numeric score.
   The default rubric scores completed non-empty diffs at `1000 + changedFiles`,
   completed empty diffs at `1`, and failed/cancelled candidates at `0`.
4. `selectArenaWinner()` is deterministic: highest score, then earliest
   variant input order, then lexicographic id. Non-completed candidates are
   ineligible; if none completed the winner is `null`.
5. Loser workspaces (and branches) are cleaned immediately after selection.
   The winner workspace is retained.
6. The parent worktree is **not modified** during the arena run; it stays
   clean while candidates execute and after selection.
7. `arena.applyWinner({ approved: true, ... })` is the only path that applies
   the winner to the parent, using `fleet/apply-back.ts` (`3way` default,
   `merge`, or `cherry-pick`). Calling it without `approved: true` is a no-op
   returning `{ applied: false, reason: "explicit approval required" }`.
   By default the winner workspace is cleaned after a successful apply.
8. `arena.cleanup()` removes any remaining candidate workspaces.

If the arena signal aborts, or a spawn/scoring error occurs, all created
workspaces are cancelled and cleaned before the error propagates.

## Honesty / scope notes

- Workspace and environment isolation is process/workspace-level hygiene, not
  a VM or hostile multi-tenant security boundary. Shell processes share the
  host kernel and OS user; use `sandboxPolicy` (`off` / `auto` / `strict`) to
  opt into the platform sandbox adapter for tool execution.
- Child sessions live in the child's private root and are removed with the
  workspace; the report transcript is the durable result contract.
- Git worktrees require the source directory to be a git repository with a
  valid HEAD; non-git sources fall back to temp-copy workspaces, which do not
  produce git diffs for arena apply.

## Verification

Targeted tests:

```sh
npx vitest run src/subagents/__tests__/isolation.test.ts src/subagents/__tests__/arena.test.ts
npx tsc --noEmit -p tsconfig.json
```

Coverage:

- 3 concurrent children with distinct workspaces/HOME/TMPDIR/session,
  allowlisted env with parent secrets absent, and failed parent escape
  read/write attempts.
- Parent abort cancels children, kills the running shell process group, and
  removes all workspaces.
- Mid-run steer delivery visible in the child transcript, provider request,
  and session JSONL.
- Temp-copy workspace fallback + env allowlist unit checks.
- Arena winner selection by rubric, deterministic tie-breaking, clean parent
  worktree before apply, approval-gated apply, loser cleanup, and full cleanup.
