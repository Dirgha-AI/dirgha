# Desktop plan mode and plan review

<!-- evidence: desktop/src/features/plan/PlanReview.test.tsx desktop/src/features/plan/usePlanReview.test.tsx -->

Desktop plan mode turns a Turn's structured plan into a review artifact: the
agent proposes the steps, the reader comments on them, and nothing that writes
or executes runs until the plan is approved.

The code lives in `desktop/src/features/plan/`:

| File | Role |
| --- | --- |
| `planReview.ts` | The review artifact, its pure operations, the gate and the persistence format. |
| `planReviewStore.ts` | Per-Turn local storage (validated on load, best effort on save). |
| `usePlanReview.ts` | Seeds a review from the Turn plan, follows live updates, persists it. |
| `PlanReview.tsx` | The review surface: steps, per-step comments, approve / reject / continue. |

## The gate

Every tool call passes `evaluatePlanGate` before it can run, and
`executeGatedToolCall` is the only path that executes one:

- Outside plan mode every call is allowed.
- In plan mode, read-only calls (`read_file`, `search_grep`, `search_glob`,
  `fs_ls`, `git_status`, and the browser's `content` / `close`) are allowed.
- A write or exec call (including every unknown tool name) **pauses** until a
  plan exists and is approved.
- A rejected plan **blocks** the call. A plan that changed after approval is
  stale and blocks too, as does a review that belongs to another Turn.

The gate fails closed: the read set is an allowlist, an approval is bound to
one Turn and one plan revision, and a persisted approval whose revision does
not match loads as pending.

## Review lifecycle

1. The Turn publishes a plan; the desktop seeds a review at revision 1.
2. The reader adds, edits or deletes comments per step.
3. Approve records the decision for the current revision and enables
   execution; reject blocks it for the rest of the Turn.
4. A live plan update moves the review to the next revision and drops the
   old decision, so an approval never silently covers a different plan.
5. The review is stored per Turn in `localStorage` and restored on reload.

The approval card for a write or exec call shows the gate's reason and keeps
its allow actions disabled while the plan is not approved; denying is always
available.

## Layout

The surface renders the same DOM at every width and picks its layout from the
viewport: `compact` at 320 (single column, stacked actions), `medium` at 768,
and `wide` at 1440. DOM tests cover all three widths without a browser.

## Tests

```bash
cd desktop
npx vitest run src/features/plan src/features/execution/ApprovalCard.test.tsx \
  src/features/thread/EditablePlan.test.tsx src/features/thread/TurnBlock.test.tsx
npx tsc --noEmit -p tsconfig.json
```
