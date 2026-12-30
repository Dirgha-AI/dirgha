# The autonomous Build → Test → Auto-Merge loop (`dirgha loop`)

<!-- evidence: src/loop/__tests__/dispatcher.test.ts src/loop/__tests__/scope.test.ts src/loop/__tests__/review.test.ts -->

`dirgha loop` is the local-first dispatcher and merge rail that turns ready
tickets in the native work tracker (`.dirgha/work/items.json`) or a
`board.jsonl` file into reviewed, tested, auto-merged pull requests without a
founder in the middle. It is built on the existing work loop (`dirgha work`,
`dirgha pr`, `dirgha merge`) and the task worktree helpers — no hosted control
plane, no external SaaS, no paid CI or merge-queue tiers.

## The four tiers

| Tier | Where | What |
|---|---|---|
| 0 Dispatcher | `dirgha loop plan\|tick\|start\|stop\|status` | Pulls ready tickets in priority order, enforces non-overlapping scope locks, creates an isolated worktree + branch per ticket, runs the worker, runs fast pre-flight checks (lint, typecheck, targeted tests), commits, pushes and opens a PR with the structured template and labels. |
| 1 Fast rail | `.github/workflows/ci-fast.yml`, `auto-merge.yml`, `scripts/auto-merge-guard.mjs` | Blocking checks (`lint`, `typecheck`, `unit`, `drift`, `secret-scan`, `review-guard`) + `river-review` commit status. Eligible PRs get `gh pr merge --auto --squash --delete-branch`; failures bounce back with the exact log (max 3 attempts, then `needs-human`). |
| 2 Post-merge | `.github/workflows/ci-heavy.yml`, `dirgha loop postmerge` | Heavy suites run on `main` after merge and always upload artifacts. Failures open a P0 `post-merge-regression` ticket for a fix-or-revert worker. Cancelled, timed-out, and startup-failed runs instead open a P0 `post-merge-verification-incomplete` ticket requiring exact-SHA verification, with no automatic revert or `auto-merge`; these conclusions do not establish a test regression. Aggregate `failure` runs require job inspection because GitHub can use that conclusion when jobs were cancelled. Only an actual failed job retains automatic regression handling. Cancellation-only and zero-job runs, and missing, failed, thrown, or malformed job metadata, instead become incomplete verification: unavailable evidence never justifies an automatic revert. Every nonzero log-query exit remains an intake warning; output text never overrides that exit status, and diagnostics do not change an established regression into incomplete verification. Verification and regression tickets are deduplicated separately using labels before legacy titles, never log contents. |
| 3 Founder gate | `src/loop/scope.ts`, `scripts/auto-merge-guard.mjs` | Release/publish workflows, CI merge-gate workflows, security/fail-closed engines, auth/keychain/crypto, website/paper/grant paths, version bumps and blast radius >15 files or >800 LOC outside fixtures are never auto-merged. |

## Ticket metadata

A ticket is eligible for the dispatcher when it has the `auto-merge` label and
a declared scope. Scope globs come from a `## Scope` section in the description
or `scope:<glob>` labels:

```markdown
## Scope
- src/cli/subcommands/work.ts
- src/cli/subcommands/__tests__/**
- CHANGELOG.md
```

Labels: `auto-merge`, `founder-gate`, `needs-human`, `risk:low|medium|high`,
`review:approved`, `post-merge-regression`,
`post-merge-verification-incomplete`, `exact-sha-rerun`, `p0`, `revert`.
Repository setup provisions these labels; see `scripts/setup-auto-merge.sh`.

Two tickets whose scope globs overlap cannot run at the same time: the
dispatcher holds a scope lock in `.dirgha/loop/locks.json` from claim until the
PR merges or closes. Stale locks (dead pid or expired TTL) are reclaimed on the
next tick.

## Commands

```bash
# Dry run: ready tickets, scope locks and eligibility
dirgha loop plan

# One dispatcher pass (dry run by default; --apply claims, builds and opens PRs)
dirgha loop tick --apply --worker "node scripts/my-worker.mjs"

# Background daemon (pid in .dirgha/loop/state.json)
dirgha loop start --interval 120 --max-parallel 2 --worker "node scripts/my-worker.mjs"
dirgha loop status
dirgha loop stop

# Automated review: deterministic guard + optional model review
dirgha loop review --pr 123 --apply

# Evaluate and merge (or enable GitHub auto-merge)
dirgha loop merge --pr 123 --apply

# Tier 2: file P0 tickets for failed or incomplete ci-heavy runs on main
dirgha loop postmerge --apply

# Apply repo settings, labels and branch protection (idempotent)
dirgha loop setup --apply
```

The worker is any command run inside the ticket's worktree with
`DIRGHA_WORK_ITEM_*`, `DIRGHA_LOOP_TICKET`, `DIRGHA_LOOP_BRANCH` and
`DIRGHA_WORKTREE` in the environment. Tickets labelled `revert` with a
`Revert commit: <sha>` line use the built-in `git revert --no-edit <sha>`
worker.

## State files

- `.dirgha/loop/state.json` — daemon state (pid, interval, ticks, last error).
- `.dirgha/loop/locks.json` — active scope locks.
- `.dirgha/loop/runs.jsonl` — append-only run log (ticket, branch, worktree, PR, status).
- `.dirgha/work/items.json` + `.dirgha/work/activity.jsonl` — native tracker.
- `board.jsonl` — optional external board (`--board <path>`), updated in place.

## Review signal and labels

- Required checks on `main`: `lint`, `typecheck`, `unit`, `drift`, `secret-scan`, `review-guard`.
- `river-review` commit status on the exact head SHA (`success` / `failure`), set by a reviewer other than the pull request author. A status the author set on its own pull request is refused, and the `review:approved` label is not a review signal (a label is not bound to the head SHA).
- `auto-merge` label = eligible for the rail; `founder-gate` = never auto-merged; `needs-human` = removed from the rail.

## What still needs Salik

Any PR labelled `founder-gate` (release/publish workflows, version bumps, CI
merge-gate workflows, security/fail-closed engines, auth/keychain/crypto,
website/public copy/paper/grant paths, blast radius over the limit), any PR
that reaches 3 failed attempts, any post-merge regression that cannot be
reverted cleanly, and every external send, payment, application, deploy, tag
or publish.
