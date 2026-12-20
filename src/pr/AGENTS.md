# src/pr — stacked pull requests, guided review, and bounded autofix

Purpose: CLI-facing primitives for working with chains of pull requests and
walking a diff hunk by hunk.

Entry points:
- `stack.ts` — derive stack chains from PR base refs (`deriveStacks`), render
  status (`renderStackStatus`), plan/apply restacks (`restackStacks`).
- `forge.ts` — injectable forge (`gh`) runner plus PR metadata fetch/parse.
- `diff.ts` — deterministic unified-diff parser (files, hunks, lines).
- `review.ts` — hunk walker, annotation validation, review artifact JSON and
  deterministic Markdown (`buildReviewArtifact`, `renderReviewMarkdown`).
- `autofix.ts` — injectable fix proposer, approval gate, bounded retry loop,
  and `git apply` patch applier (`runAutofixLoop`).
- `../../cli/subcommands/pr.ts` — `dirgha pr stack status|restack` and
  `dirgha pr review`.

Invariants:
- Every git/forge/model/filesystem side effect is injected (fakeable in tests).
- Restack is dry-run by default; `--apply` refuses dirty worktrees and stops
  on the first conflict (aborting the in-progress rebase).
- Autofix never commits, pushes, or writes a patch without explicit approval;
  attempts are bounded per finding and every outcome is recorded.
- Review artifacts are deterministic: sorted findings, no wall-clock fields,
  content hash of the diff.

Test command:
`node_modules/.bin/vitest run src/pr`
