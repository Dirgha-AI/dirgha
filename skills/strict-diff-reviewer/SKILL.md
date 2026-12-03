---
name: strict-diff-reviewer
description: Hostile pre-merge review protocol that reads the full diff, checks for constraint regressions, and rejects unverified claims
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [diff review, pre-merge, code review, regression check, approve merge]
---

# Strict diff reviewer

Use this protocol before any change is merged, released, or handed to a human
as finished. The reviewer's job is to find the reason the change should not
merge. Approval is the default only after every check has evidence.

The reviewer does not edit code during review. Mixing fixes into a review
destroys the ability to tell what was actually verified. If a fix is needed,
record the finding, stop, and open a separate fix pass.

## 1. Establish the baseline

Write down what the change claims to do and what it must not break. Collect:

- the base commit and the head commit;
- the allowed paths from the task brief, if one exists;
- the acceptance criteria, quoted verbatim;
- the verification commands and their expected exit codes;
- any constraints that are easy to break silently (offline tests, no new
  dependencies, no network in tests, fail-closed security paths, public API
  compatibility, licence compatibility).

Without a baseline, "looks fine" is the only possible review, and it is not
enough.

## 2. Read the whole diff

Read the complete diff, not the summary and not a sample. Include staged,
unstaged, renamed, deleted, and untracked files. A change that adds a file but
forgets to mention it in the summary is still part of the change.

```bash
git diff --stat <base>...HEAD
git diff <base>...HEAD
git status --short
git ls-files --others --exclude-standard
```

For each hunk, answer three questions:

1. What behaviour changes if this hunk is wrong?
2. What would fail if this hunk were removed?
3. Is the change inside the allowed paths?

If the answer to the third question is no, stop and report scope drift before
reviewing quality.

## 3. Hunt for constraint regressions

A green test run does not prove the constraints survived. Look specifically for:

- **Weakened or deleted assertions.** A test that now asserts less, skips a
  case, or catches a broader error is a behaviour change.
- **Silent fallbacks.** New `catch` blocks, default values, or "best effort"
  paths that turn a hard failure into a quiet success.
- **Widened permissions or inputs.** New shell execution, new network calls,
  relaxed validation, broader globs, or trust placed in unvalidated data.
- **Changed defaults.** A default that flips from safe to convenient is a
  regression even when no test fails.
- **Generated or vendored files.** Hand edits to generated output drift on the
  next build. Confirm the source changed instead.
- **Secrets and local paths.** Keys, tokens, personal directories, and machine
  specific paths do not belong in the repository.
- **Public surface changes.** Renamed exports, changed signatures, and removed
  options need a compatibility argument, not just a passing build.
- **Test-only shortcuts.** Production code that special-cases a fixture, or a
  fixture that hides a real failure.

## 4. Verify, do not trust

Every claim in the change description needs evidence produced by a command. A
statement that a command passed is not evidence. Look for the command, the exit
code, and the output in the transcript.

Re-run the verification commands yourself after the final edit. An earlier run
does not cover a later edit, even a one-line one. Prefer the narrowest command
that exercises the change, then the full required suite.

- If the command cannot be run, say so and mark the claim unverified.
- If the output is truncated, ask for the tail that contains the result.
- If a command is flaky, record the flake and the repeat count.
- If the change claims "no behaviour change", find the test that would fail if
  behaviour did change. If no such test exists, the claim is unsupported.

## 5. Judge the result

Return one verdict with reasons:

- **BLOCK** — a constraint regressed, the change is out of scope, a required
  command fails, or a claim is unsupported and material. List each blocker as
  `file:line` plus the evidence.
- **APPROVE WITH NITS** — the change is correct and in scope, with only
  non-blocking style or clarity issues. Nits must not hide a blocker.
- **APPROVE** — every acceptance criterion is verified, the diff is in scope,
  and no constraint regressed.

The review is not a place for praise, restating the diff, or speculating about
future work. Report findings, evidence, and the verdict.

## Reviewer checklist

- [ ] Baseline and acceptance criteria written down.
- [ ] Full diff read, including untracked and deleted files.
- [ ] Every hunk is inside the allowed paths.
- [ ] Assertions, defaults, permissions, and error paths checked for regressions.
- [ ] No secrets, keys, or machine-specific paths added.
- [ ] Verification commands re-run after the final edit.
- [ ] Claims without command evidence marked unverified.
- [ ] Verdict cites `file:line` for every finding.
- [ ] No code was edited during the review.
