# B5 Reviews — Dirgha implementation parity report

## Scope and source

Implements the **B5 Reviews** scope in the task: guided review, inline comments,
approve / request changes / merge, and agent attribution. This is the CLI and
`src/pr` / `src/merge` slice; it does not claim desktop parity with Linear.

The referenced `reports/2026-12-27-linear-parity-matrix-and-merge-plans.md` is
not present in the `abc/main` checkout or its file history at the origin tip.
It was not recreated or modified. Existing deterministic review guides, the
merge-gate machinery and existing GitHub comment adapters were inspected and
reused instead. No unrelated user files were deleted.

## Delivered behavior

### Guides and anchored inline comments

- `ReviewArtifact.steps` is the global review guide. `step.index` is 1-based
  across all files; `step.hunk` is the file-specific, one-based hunk index
  (reset to 1 in each file).
  Findings bind to `{ file, line, side, hunk }`, and comments locate the guide
  with the `(file, hunk)` pair, not a global index alone. Renamed-file steps
  retain an optional `oldFile`, so deleted-line (`LEFT`) comments use the old
  repository path without changing ordinary guide steps.
- Ordinary `pr review --post` remains `gh pr comment ...`: the Markdown guide
  retains file-local findings, including off-diff annotations. Existing
  JSON-output behavior for tests and `pr ship` is preserved.
- `--post --inline` emits a native `COMMENT` review. Each anchored finding is
  attached to its new (`RIGHT`) or old (`LEFT`) file line in the same request.
  An unanchored finding or a missing/mismatched guide step fails closed; it is
  not silently converted to a different location.
- Inline comments retain finding id, severity/category, source, confidence,
  global guide-step number and text. This integrates model and security
  annotations with hand-written guide annotations.

### Formal decisions and attribution

- `--post --approve` / `--post --request-changes` submit `APPROVE` /
  `REQUEST_CHANGES` through one `gh api .../pulls/<n>/reviews` request. They
  are mutually exclusive and may be combined with `--inline`.
- Live submission requires `--head-sha=<full reviewed SHA>`. `--head` (or the
  current branch) and `--base` are resolved to immutable commits, and exactly
  those two commits generate the three-dot diff. The resolved head must equal
  `--head-sha`; an unverifiable hand-written `--diff` is rejected for live
  formal reviews. PR number, URL, repository, `baseRefName`, `baseRefOid` and
  `headRefOid` are checked before the request. The reviewed base branch and
  commit, as well as the head, must match the PR's current forge state; the
  remote head is sent as `commit_id`.
- `--dry-run` formal reviews make **zero forge calls**, even without a resolved
  PR number and without `--head-sha`. Live submission, not `--apply`, is
  controlled by explicitly removing `--dry-run` from `--post`.
- `--as-agent=<name>` marks the body and each inline comment with
  `Dirgha attribution: agent <name>`. It supplies reviewer identity to signed
  `pr.review` receipts. Model/provider metadata is retained when available.
  Human `--reviewer=<name>` is mutually exclusive with `--as-agent`.
- Attribution declares who used the CLI; it is not a claim that the forge
  authenticated a separate agent account. Existing GitHub comments are not
  rewritten or claimed as agent comments. The owning `gh` account remains
  visible at the forge.

### Merge

- `pr merge [check]` delegates to the existing `dirgha merge check`, with
  dry-run by default and its existing `gh pr merge --match-head-commit`
  implementation for explicitly authorized `--apply`.
- No direct/un-gated merge route was added. Refused checks, reviews, policy,
  risk, changelog, secret or independent-review gates cannot invoke merge.
- The gate folds submitted decisions case-insensitively per reviewer; comment/
  pending states preserve the prior decision. Dismissing a change request makes
  that review no longer outstanding, but unrelated dismissal entries cannot
  erase an earlier outstanding request or stale later approval. The compact
  GitHub list has no review id for that association, so ambiguous histories
  remain blocked until an exact-head re-approval.

## Tests and evidence

Focused offline tests cover the submit helper, existing review/diff behavior,
merge-gate semantics and the public CLI with injected git/forge runners:

```bash
/data/home/dirgha/node_modules/.bin/vitest run --config .local-b5-vitest.config.ts \
  --pool=threads --maxWorkers=1 --no-file-parallelism --no-isolate --silent=true
```

`src/pr/__tests__/review-submit.test.ts` checks dry-run call counts, payload
commit/event/comment binding, attribution, endpoints and enterprise hosts,
malformed/mismatched/forged metadata refused before POST, forge errors and
cleanup of the process-private request body.
`src/cli/subcommands/__tests__/pr-review-submit.test.ts` runs the public CLI:
legacy single comments, native request-changes with an agent-signed receipt,
an approval dry run without forge calls, invalid flags/heads, and allowed and
refused `pr merge` routes. No live external PR is modified by these tests.
`src/merge/__tests__/gate.test.ts` covers latest reviewer decisions and the
requested-change override regression.

**Final relevant suite: 215 tests in 25 files passed** after integrating
updated `origin/main` at `b7078b0d`. This covers all `src/pr`, `src/merge`,
and PR/merge CLI tests, including native review and gate regressions and the
`pr fix` re-review fixture. A separate post-integration workflow run passed
**12/12 MCP tests**, including the eleven-gate assertion. Changed-file ESLint
passed on the updated base. The changed production files also passed a focused
Source-file TypeScript check at the earlier integrated commit `33c028d0`;
the authoritative repository-wide CI typecheck passed at `40ff4e47` as below.
An ambient declaration for the unrelated optional `kokoro-js` package was needed because the shared dependency
set lacks it while `src/tools/studio.ts` is retained through a transitive CLI
import. Tests used bounded concurrency and the hermetic offline-home setup.

At integrated head `40ff4e4793edb4121cadaf943d3c10b0981f98de`, **all 10 CI
checks passed**, including repository-wide lint/typecheck and the full offline
unit job ([CI run](https://github.com/Dirgha-AI/dirgha/actions/runs/52905440270)).
No full local repository test suite, full local typecheck/build, or live
GitHub review/merge is claimed. The independent read-only re-review found no
remaining P1/P2 correctness findings after the provenance and dismissal fixes.

Validation used the repository's installed shared dependencies through
temporary, untracked local resolver configs because this checkout's
`node_modules` symlink is dangling. Those configs were removed after the
checks and are not part of the product or PR.

## Residual scope disposition

### Delivered in this slice

The explicitly requested guide, inline-comment, decision, gated-merge alias,
and CLI-declared attribution behaviors above are implemented with offline
regression coverage. Native decisions and their inline comments are submitted
in one request; formal live reviews bind the generated diff to an immutable
local base and head, and check both against the current forge PR state.
`base_sha` is carried compatibly in review artifacts and signed receipts.
Merge reuses the existing gate and head-matched executor rather than
bypassing either.

### Not verifiable here

- The exact wording, merge-plan dependencies and acceptance details of the
  named source matrix cannot be verified because that file is absent locally
  and from all available history. Only parity with the explicit B5 scope in
  the request is claimed, not unobserved row details.
- Live GitHub API-contract behavior, forge-side rendering, authenticated
  account identity and actual merge execution were not smoke-tested on this
  PR. Offline fakes verify exact commands and payloads; they do not prove an
  external service accepted them. Agent attribution is not independent forge
  account verification.

### Intentionally outside this patch

- No desktop review UI, Linear issue-thread synchronization, external Linear
  host integration or raw-filesystem merge implementation was added.
- Existing GitHub inline comments, replies and resolution state are not
  imported into Dirgha artifacts. There is no `pr review --dismiss` command;
  dismissal is only interpreted as part of the existing merge-gate input.
  The legacy `BLOCKED` state was not turned into a new standalone blocker.
- Legacy `pr review --post` and `pr ship` retain their single issue-comment
  behavior rather than silently becoming formal or base/head-gated reviews.
  There is no `runPrePushReview` helper in this revision. `runShip` collects
  immutable local endpoints and builds the guide before its legacy post step;
  the new remote-base/head and formal-decision guarantees apply only to the
  native review path. This does not add a mandatory formal-review gate to
  `ship` itself; the documented gated workflows explicitly call the native
  review path.

## Upstream Linear limitations / follow-ups

- No desktop review UI or Linear issue-thread synchronization is implemented.
  The delivered review surface is the authenticated GitHub PR via GitHub CLI,
  with Dirgha's deterministic offline artifact and receipt.
- Native GitHub review threads/resolution are not translated into synthetic
  upstream `comment_edit...` / resolve markers. Existing GitHub comments are
  not imported as Dirgha-authored inline findings.
- Agent attribution is explicit content plus an optionally signed receipt;
  forge login identity and cryptographically authenticated provenance remain
  distinct. Live GitHub submission was not smoke-tested against another PR.
- The unavailable source matrix must be consulted before making claims about
  any additional B5 checklist items beyond the scope stated in the task.
