# Stacked pull requests, guided review, bounded autofix and ship

<!-- evidence: src/pr/__tests__/review.test.ts -->

The `dirgha pr` command and `src/pr/` module add the pull-request loop on top
of the injectable git/forge helpers in `src/git/`: stacked pull requests,
guided review, a bounded autofix loop, a one-command ship flow and a
deterministic review comment. Every command that changes a remote or the
working tree is **dry-run by default**: it prints the exact argv and writes
nothing until `--apply` (or `--post`) is passed.

## Stacked pull requests

A stack is derived from pull-request metadata: each PR's parent is the branch
it targets (`base`), and chains are ordered oldest -> newest. Cycles and
duplicate head branches fail closed with an explicit error.

```bash
dirgha pr stack status
dirgha pr stack status --from=prs.json --json
dirgha pr stack restack            # dry run (default)
dirgha pr stack restack --apply    # perform rebases
```

- `status` fetches PRs through `gh pr list --json ...` (injectable
  `GhRunner`); `--from=<file>` reads the same records offline from JSON.
- `restack` rebases each child branch onto its parent's current tip. When a
  lower PR is `merged`, its children retarget the chain's trunk base.
- Dry run is the default and reports `needs-restack` steps with the exact
  `git rebase <parent> <child>` argv. `--apply` refuses a dirty worktree,
  aborts on the first conflict, stops without touching later branches, and
  returns a non-zero exit with a clear conflict message.
- `restack` is implemented with an injectable `CommandRunner`; tests cover a
  fake runner and one real temporary repository.

## Guided review

```bash
dirgha pr review --base=main --step
dirgha pr review --diff=change.diff --annotations=findings.json \
  --out=review.json --md=review.md
dirgha pr review --base=main --annotations=findings.json --post --pr=42
dirgha pr review --base=main --annotations=findings.json --post --pr=42 --dry-run
```

`pr review` collects the three-dot diff (`base...head`) or reads `--diff`,
parses it into files and hunks, and walks hunks one by one. With `--step` in
an interactive terminal it prints each hunk and prompts for an optional
annotation JSON object (`file`, `line`, `category`, `severity`, `confidence`,
optional `message`); annotations can also be supplied non-interactively with
`--annotations=<file>`.

The output artifact is deterministic (no timestamps, sorted findings, SHA-256
of the diff): JSON is written with `--out`, Markdown with `--md`, and either
is printed to stdout with `--json` / default text output. Invalid categories,
severities, confidence outside `[0, 1]`, missing files, or non-positive lines
fail closed with an explicit error.

`--post` preserves the original `gh pr comment <n> --body-file <file>` path.
The PR number comes from `--pr=<n>` or, when omitted, from `gh pr view --json
number` on the current branch. Add `--dry-run` to print the command without
posting. With `--json`, the output is `{ "artifact": ..., "post": ... }` when
posting or additional review passes were requested.

### Inline comments, approvals and requested changes

The artifact's `steps` are the review guide. Each stores a **globally indexed**
`index` (1, 2, ... across the complete diff), the file-specific one-based
`hunk` (which resets to 1 for each file), the canonical file `path` and the
`{ file, hunk }`; the global step index is display metadata, never a substitute
for that pair. Rebuild an artifact after changing its diff or annotations.

```bash
# Native COMMENT review with one inline comment per anchored finding.
dirgha pr review --base=main --annotations=findings.json \
  --post --inline --pr=42 --head-sha="$(git rev-parse HEAD)"

# A formal decision can include inline comments or only the Markdown guide.
dirgha pr review --base=main --annotations=findings.json \
  --post --inline --request-changes --pr=42 --as-agent=dirgha-review \
  --head-sha="$(git rev-parse HEAD)"
dirgha pr review --base=main --post --approve --pr=42 \
  --reviewer=alice --head-sha="$(git rev-parse HEAD)"

# Dry-run discovery is safe without a PR number or --head-sha.
dirgha pr review --diff=change.diff --annotations=findings.json \
  --post --inline --approve --as-agent=dirgha-review --dry-run --json
```

`--inline` and the mutually exclusive `--approve` / `--request-changes`
options require `--post` and submit **one** GitHub review through
`POST repos/{owner}/{repo}/pulls/{pr}/reviews`. Each event (`COMMENT`,
`APPROVE`, `REQUEST_CHANGES`), Markdown body and inline comment set share that
atomic request. New-side comments use `RIGHT`, old-side comments `LEFT`; they
are annotated with the canonical finding id, severity/category, source,
confidence and global guide step. Findings without a hunk line fail the whole
inline submission instead of silently falling back to a general comment.
Use ordinary `--post` to retain off-diff notes in the usual single comment.

For a live formal review, `--head-sha=<full reviewed commit SHA>` is required.
Dirgha resolves `--base=<branch>` and `--head=<ref>` (or the current branch)
to full commits **before** generating the three-dot diff, and generates that diff
from the two immutable SHAs. The base must be the PR base branch itself (for
example `main`, not a differently named local alias). Dirgha then reads the PR
number, URL, `baseRefName`, `baseRefOid` and `headRefOid`, validates the
requested repository, compares both remote endpoints with the reviewed base
and head, requires the resolved head to equal `--head-sha`, and sends the head
as `commit_id`. A wrong base branch, stale local base, changed or mismatched
local/remote head, malformed or missing endpoint, PR number or URL mismatch,
repository mismatch or forge error exits 1 without submitting. Generated
artifacts and signed `pr.review` receipts retain optional `baseSha` / `base_sha`
and `headSha` / `head_sha` provenance. Live formal reviews require this
Git-collected provenance: an arbitrary `--diff` file may be reviewed or
formally dry-run, but cannot be live-submitted. Renamed-file
steps retain the old repository path for deleted-line (`LEFT`) comments.
Enterprise GitHub URLs resolve through `gh api --hostname`.
`--dry-run` does not call the forge, even to resolve an omitted PR number.
There is no review `--apply` step: remove `--dry-run` to submit an explicitly
requested `--post` review. Temporary JSON request files are process-private
and removed after every attempt.

`--as-agent=<name>` adds `Dirgha attribution: agent <name>` to the body and
every inline comment. The same identity flows into `pr.review` receipts. It is
CLI-declared authorship, not a claim that the forge authenticated a separate
agent: the `gh` account remains accountable. Model reviews retain their model
and provider metadata (with optional agent attribution through `--as-agent`).
`--reviewer=<name>` identifies a human author and is mutually exclusive with
`--as-agent`. Empty or multiline identities are rejected. Existing pre-existing
GitHub review comments are not imported or relabelled.

### Gated merge

```bash
dirgha pr merge --pr=42 --review=review.json --reviewer=alice
dirgha pr merge check --pr=42 --review=review.json --reviewer=alice --apply
```

`pr merge` is an alias for the existing deterministic `dirgha merge check`,
not a second merge implementation. It is a dry run without `--apply`; no
review decision itself triggers a merge. `--apply` squash-merges only after
all existing gates allow it, including exact-head checks and approvals,
independent review, a matching diff receipt, no high/critical findings,
changelog/secret/policy checks and the risk-tier approval count. Apply still
requires the user's execution permission outside this CLI.

The gate folds decisions per reviewer (case-insensitive) in supplied chronological
order. `COMMENTED` and `PENDING` preserve the previous submitted decision. `DISMISSED`
entries do not advance that fold: GitHub mutates the dismissed review itself and
this compact representation has no review id with which to associate another
entry. A lone dismissed change request therefore clears; a later unrelated
dismissal cannot hide an earlier outstanding change request. Ambiguous mixed
histories fail closed until an exact-head re-approval. An outstanding change
request blocks even with another author's approval and with zero required
approvals. A stale later approval also blocks, even when the risk tier separately
requires zero approvals. Duplicate approvals by one reviewer cannot satisfy a
multi-approver requirement. Refusal never invokes
`gh pr merge`; the actual merge argument still includes
`--match-head-commit`. See `dirgha merge --help` for policy and receipt options.


## Model-backed bug finder

`--model=<m>` on `pr review` is the separate model review adapter
(`src/pr/review-adapter.ts`), which requires `DIRGHA_REVIEW_BASE_URL` (or
`OPENAI_BASE_URL`) and `DIRGHA_REVIEW_MODEL`. The provider-registry bug
finder below uses `--bug-finder=<provider/model>`.

```bash
dirgha pr review --base=main --bug-finder=<provider/model> --json
dirgha pr review --diff=change.diff --bug-finder=<provider/model> --max-findings=10 \
  --out=review.json --md=review.md
dirgha pr review --diff=change.diff --bug-finder=<provider/model> --dry-run
```

`--bug-finder=<provider/model>` sends the diff to a model through the same
provider registry `pr autofix` uses and adds its findings to the review
artifact with `source: "model"`. The model is asked for a JSON array of
`{file, line, category, severity, confidence, message}` objects; fenced or
bare JSON and an object with a `findings` array are accepted. A finding that
names a file outside the diff, a non-positive line, an unknown category or
severity, or a duplicate is dropped with a reason instead of being coerced; a
missing confidence defaults to 0.5 and out-of-range values are clamped to
`[0, 1]`. `--max-findings=<n>` caps how many model findings are kept
(default 20), and diffs longer than 60 000 characters are truncated with a
note in the prompt and `truncated: true` in the summary.

Model findings are never applied, committed or posted on their own: they join
hand-written annotations in the same artifact, keep their `source` in the
Markdown (`· source: model`), and go through the same validation. With
`--json` the output is `{ "artifact": ..., "modelReview": { "model",
"findings", "dropped", "truncated" } }` (plus `post` when `--post` is
used). `--bug-finder --dry-run` prints the system and user prompt without calling
the model; `--dry-run --json` returns the same prompt as JSON. With
`--post` as well, the prompt goes to stderr and the post dry run still
prints its placeholder command. A bare `--bug-finder` or `--max-findings` flag
(no value) and an empty `--bug-finder=` exit 1 with an explicit error. A model
call that fails exits 1 with the provider error and writes no artifact.

## Security review

```bash
dirgha pr review --base=main --security --json
dirgha pr review --diff=change.diff --security --out=review.json --md=review.md
dirgha pr review --diff=change.diff --security-external --json
```

`--security` runs the built-in secret scanner over every added line in the
diff and maps each hit to its new-file line number. Findings join the review
artifact with `category: "security"`, `source: "security"` and the scanner's
redacted match. Every patch line in the artifact (added, context and deleted)
is passed through the same redaction, and `--step` prints the redacted patch,
so the raw secret is never written to the artifact, Markdown, JSON or step
output. Deleted lines, context lines, deleted files and binary files are not
scanned for findings. Error-level rules become `high` severity and warnings become
`medium`, with confidence 0.9.

`--security-external` (alone or with `--security`) also runs the local
external scanners (gitleaks, semgrep, trivy — the built-in directory scanner
is left out because the diff pass already covers it) over the working
directory and keeps only findings whose file is in the diff: a finding on an
added line keeps its line, one on another line of a changed file is attached
to the first added line with a warning, and findings outside the diff are
dropped and summarized in one warning. A scanner that is not installed is reported as skipped, and a
scanner that fails is reported as failed — neither fails the review. External
findings use confidence 0.8 and carry `[scanner:ruleId]` in the message.

With `--json` the output adds `securityReview: { "builtin": { "findings",
"scannedFiles", "scannedLines" }, "external"?: { "requested", "completed",
"skipped", "failed", "findings", "warnings" } }`. Without `--json` a
one-line summary goes to stderr (including failed scanners and the warning
count) followed by each external warning, and the Markdown review goes to
stdout. `--security` and `--security-external` are switches: `--security=true`
is accepted, any other `=` value exits 1.

## Risk score, triage states and external findings

```bash
dirgha pr review --diff=change.diff --import=findings.sarif --json
dirgha pr review --diff=change.diff --import=findings.json \
  --triage F1=dismissed,F3=acknowledged --out=review.json
dirgha merge check --pr 42 --review review.json --observe --json
```

The review risk score is deterministic: `scorePrRisk` (`src/pr/risk.ts`)
classifies every changed path with an explicit table — auth, payments,
secrets, PII, migrations, infra and the safety gate are high risk; API
contracts and config are medium; tests, docs and plain code are low — adds
weight for labels (`risk:high`, `risk:critical`, `security`, `breaking`, …)
and for large diffs (≥ 400 lines adds 10, ≥ 800 adds 20, capped at 100), and
returns `{ tier, score, reasons }`. The merge gate records the score in the
`pr.merge.decision` receipt and in `merge check --json` output.

`--triage <F1=state,...>` moves findings between `open`, `resolved`,
`dismissed` and `acknowledged` (`src/pr/triage.ts`). Only open high/critical
findings fail the `no_open_high_findings` merge gate and count toward
`open_high` in the signed `pr.review` receipt; the artifact summary gains
`byTriage` counts, and terminal states (`resolved`, `dismissed`) can only be
reopened before being acknowledged or resolved again.

`--import=<file>` merges external findings from a SARIF 2.1.0 log or a JSON
finding list (`src/pr/import-findings.ts`). SARIF levels map to severities
(`error` → high, `warning` → medium, `note` → low, `none` → info; `level`
wins over `properties.severity`, which is used only when `level` is absent); every
imported finding keeps `source: "sarif" | "json"` and the tool name, and
findings on files the diff does not touch are dropped and counted in
`skipped`. Malformed imports fail closed (bad JSON, a missing or non-array
`runs`, a run entry that is not an object, a missing `findings` array), and a
bare `--import` or `--triage` without a value exits 1. With `--json` the
output adds `imported: { format, tool, findings, skipped }`.

`merge check --risk auto` (the default) derives the risk tier from the score
above instead of the old fixed `medium`; `--risk low|medium|high|very_high`
still overrides it. `--observe` runs the auto-approval rules
(`src/merge/auto-approve.ts`: low risk, no open high/critical findings, green
required checks, ≤ 10 files and ≤ 400 changed lines) and records
`would_auto_approve` plus each rule result as `observe` in the merge decision
payload and signed receipt. Observe mode never changes the gate verdict.
`--observe=true` is accepted like `--security=true`; any other `=` value
exits 1.

## Issue to PR

```bash
dirgha pr from-issue 42
dirgha pr from-issue 42 --base=develop --branch=feat/issue-42 --json
dirgha pr from-issue 42 --apply
dirgha pr from-issue --issue-file=issue.json --json
```

`pr from-issue <n>` reads the issue with
`gh issue view <n> --json number,title,body,labels,url,author,state` (or from
a saved JSON file with `--issue-file=<file>`) and drafts a branch name
(`issue/<n>-<slug>`, lowercase letters, digits and single dashes, slug capped
at 40 characters), a PR title (the issue title, capped at 120 characters) and
a PR body with a summary, the issue context (capped at 4,000 characters),
labels, the issue URL and a final `Closes #<n>` line. `--base` sets the base
branch (default `main`); `--branch` overrides the drafted branch name and is
validated (letters, digits, `.`, `_`, `/`, no leading dash, no `..`, no
trailing slash).

Dry run is the default: nothing is created and the plan prints the branch,
title, body and the commands that would run. `--apply` creates the branch
with `git switch -c` after checking that it does not already exist, then
prints the next steps (`git commit`, `dirgha pr open --base=<base> --apply`,
`dirgha pr review --base=<base> --security --post`). `--dry-run` wins over
`--apply`; `--apply=true` is accepted and any other `=` value exits 1. A
valueless `--branch`, `--base` or `--issue-file`, or passing both an issue
number and `--issue-file`, exits 1. With `--json` the output is `{ issue, draft, applied,
branchCreated? }` where `draft` carries `branch`, `base`, `title`, `body`,
`commitMessage` and `nextSteps`. A missing or non-positive issue number, a
`gh` failure, invalid issue JSON, an invalid branch name or an existing
branch exits 1 with an explicit error.
## Open a pull request

```bash
dirgha pr open --base=main
dirgha pr open --base=main --title="feat: add the thing" --summary="- one
- two" --json
dirgha pr open --base=main --apply
```

`pr open` reads the branch's commits ahead of `--base` and its diffstat,
renders a reviewable title and body (`draftPullRequest`), and prints the
`gh pr create` argv. Dry run is the default; `--apply` runs `gh pr create`
through the injectable forge runner and prints the new URL. A detached HEAD,
a branch equal to the base, or a branch with no commits ahead fails closed.

## Bounded autofix

```bash
dirgha pr autofix --from=review.json                 # preview proposals
dirgha pr autofix --base=main --annotations=findings.json --model=deepseek/deepseek-v4.1-flash-1214
dirgha pr autofix --from=review.json --apply --yes   # apply approved patches
dirgha pr autofix --from=review.json --apply         # interactive y/N per proposal
```

`pr autofix` wires `runAutofixLoop` (`src/pr/autofix.ts`) to the CLI with a
model-backed proposer and re-review (`src/pr/autofix-model.ts`):

- The proposer sends the finding and the current file content to the model
  and accepts only a parseable unified diff (fenced ```diff block or a raw
  diff). A reply with no diff is `no-proposal`, never a guessed patch.
- Every proposal is shown (`formatProposalDiff`) and must be approved before
  anything is written: `--yes` pre-approves, an interactive terminal prompts
  `y/N` per proposal, and a non-interactive run without `--yes` writes
  nothing.
- An approved patch is applied with `git apply --check` then `git apply`. The
  loop never commits, never pushes and never touches the network.
- After every accepted patch the model re-reviews the finding against the
  updated file. The finding is dropped only on an explicit resolved verdict
  (`{"resolved": true}`, or a bare `RESOLVED`); an unresolved or unparseable
  reply keeps it.
- Attempts are bounded per finding (`--max-attempts`, default 3). The report
  (`--json` or `--out=<file>`) records each outcome as `fixed`, `bounded`,
  `rejected`, `no-proposal` or `failed`.
- Preview is the default: proposals are generated and printed and no patch
  is applied. `--apply` is required to apply a patch; `--dry-run` always wins
  over `--apply` (in `pr open`, `pr autofix` and `pr ship`). The JSON report
  is still written when `--out=<file>` is given.

## Ship: push -> open -> review -> post

```bash
dirgha pr ship --base=main                 # dry-run plan
dirgha pr ship --base=main --apply         # perform the steps
dirgha pr ship --base=main --no-post       # skip the review comment
```

`pr ship` (`src/pr/ship.ts`) runs the pull-request loop in order:

1. **push** — `git push -u origin <branch>` (never force-pushes).
2. **open** — `gh pr create` unless an open PR already exists for the branch
   (looked up with `gh pr list --head <branch> --state open`).
3. **review** — collects the three-dot diff and builds the deterministic
   review artifact (annotations from `--annotations=<file>`).
4. **post** — posts the rendered review as a PR comment.

Dry run is the default: the plan lists every step with its status and exact
argv, and nothing is pushed, opened or posted. `--apply` performs the steps
and stops on the first failure. The loop never commits and never merges.
In dry run a failed `gh` lookup (for example on a machine without `gh`) is
reported in the step detail instead of aborting the plan.

## Verification

```bash
npx vitest run --config vitest.offline.config.ts \
  src/pr/__tests__/autofix.test.ts \
  src/pr/__tests__/autofix-model.test.ts \
  src/pr/__tests__/forge.test.ts \
  src/pr/__tests__/ship.test.ts \
  src/pr/__tests__/stack.test.ts \
  src/pr/__tests__/review.test.ts \
  src/pr/__tests__/model-review.test.ts \
  src/pr/__tests__/issue.test.ts \
  src/pr/__tests__/security-review.test.ts \
  src/cli/subcommands/__tests__/pr.test.ts \
  src/cli/subcommands/__tests__/pr-model.test.ts \
  src/cli/subcommands/__tests__/pr-issue.test.ts \
  src/cli/subcommands/__tests__/pr-security.test.ts
npx tsc --noEmit -p tsconfig.json
npm run lint
```
