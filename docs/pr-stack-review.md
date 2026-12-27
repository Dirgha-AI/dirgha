# Stacked pull requests, guided review, and bounded autofix

<!-- evidence: src/pr/__tests__/review.test.ts -->

The `dirgha pr` command and `src/pr/` module add three related primitives on
top of the injectable git/forge helpers in `src/git/`.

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

## Bounded autofix (library surface)

`src/pr/autofix.ts` exports `runAutofixLoop`:

- `FixProposer` is the injectable model adapter. It receives a finding and
  returns a `{ findingId, patch }` proposal (or `null`). Tests use a fake.
- Every proposal is rendered as a diff (`formatProposalDiff`) and passed to
  the injected `approve` gate. Nothing is written unless `approve` returns
  true.
- Accepted patches are applied with `git apply --check` then `git apply` via
  the injected `CommandRunner` (or a custom `PatchApplier`). The loop never
  commits, pushes, or runs network operations.
- Attempts are bounded per finding (`maxAttempts`, default 3). Each outcome
  records its status (`fixed`, `bounded`, `rejected`, `no-proposal`,
  `failed`), attempts, and proposals. A re-review runs after every accepted
  write and decides whether the finding disappeared.

### Not wired yet

There is no CLI subcommand for autofix and no built-in model adapter: the
loop is a library surface whose proposer must be supplied by the caller. The
guided-review CLI accepts annotations from a file or interactive `--step`
prompts rather than hosting an LLM review session.
