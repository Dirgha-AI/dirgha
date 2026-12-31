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
  current branch) is resolved to a commit, that immutable commit generates the
  diff, and it must equal `--head-sha`; an unverifiable hand-written `--diff` is
  rejected for live formal reviews. PR number, URL, repository and `headRefOid`
  are checked before the request; the reviewed head must exactly match the
  remote head and is sent as `commit_id`.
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

**Final relevant suite: 215 tests in 25 files passed** against the rebased
review implementation and full SHA test fixtures. This covers all `src/pr`,
`src/merge`, and PR/merge CLI tests, including native review and gate
regressions and the `pr fix` re-review fixture. Changed-file ESLint passed on
the updated base. The changed production files also passed a focused
TypeScript check at rebased commit `33c028d0`; an ambient declaration for the
unrelated optional `kokoro-js` package was needed because the shared
dependency set lacks it while `src/tools/studio.ts` is retained through a
transitive CLI import. Tests used bounded concurrency and the hermetic
offline-home setup. The full repository test suite, full repository
typecheck/build, and live GitHub review submission are not claimed as
completed. The independent read-only re-review found no remaining P1/P2
correctness findings after the provenance and dismissal fixes.

Validation uses the repository's installed shared dependencies through
temporary, untracked local resolver configs because this checkout's
`node_modules` symlink is dangling. Those configs are not part of the product
or the requested PR and will be removed after the checks.

## Upstream Linear limitations / follow-ups

- No desktop review UI or linear issue-thread synchronization is implemented.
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
