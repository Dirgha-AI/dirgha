# CI failure triage and approval-gated fixup staging

`dirgha triage ci` is a deterministic, offline loop for reading a CI failure
log, diagnosing the failure, and staging a small fixup commit in an isolated
git worktree for human approval. It never pushes, merges, installs packages,
or makes network calls.

## Usage

```bash
# Analyze a saved CI log as JSON (exit 0 diagnosed, 1 unknown)
dirgha triage ci ci.log --json

# Human-readable summary
dirgha triage ci ci.log

# Pipe a log from stdin
cat ci.log | dirgha triage ci --json

# Analyze and stage a local fixup commit in an isolated worktree
dirgha triage ci ci.log --stage --repo . --json
```

Options for `--stage`:

- `--repo <path>` — repository root (default: current directory).
- `--base <ref>` — base ref for the fixup branch (default: `HEAD`).
- `--audit <path>` — JSONL audit file (default: `~/.dirgha/audit/triage.jsonl`).

Exit codes: `0` diagnosed/staged, `1` honest unknown/no-fix/fixer-error,
`2` usage error.

## Log analyzer

`analyzeCiLog` (`src/triage/analyze.ts`) parses common failure formats into
grouped `TriageDiagnosis` records with failing step, error class, file/line
location, optional code/symbol, confidence, occurrence count and bounded,
<!-- evidence: src/triage/__tests__/analyze.test.ts -->
secret-redacted excerpts. Supported patterns include:

- GitHub Actions step logs (`##[group]Run ...`, `##[error]...`) with timestamps
  and ANSI escapes stripped;
- TypeScript diagnostics (`file(line,col): error TSxxxx: ...` and pretty form);
- generic compiler diagnostics (`file:line:col: error: ...`);
- Rust compiler errors with `-->` locations;
- Python tracebacks (`File "...", line N`) and exception lines;
- JavaScript test failures (`FAIL`, `×`, `●`, assertion errors), pytest
  `FAILED` lines, Go `--- FAIL:` blocks and Cargo panic blocks;
- lint diagnostics (flake8/ruff style, ESLint compact);
- build/module-resolution failures (`Module not found`, `Cannot find module`,
  `npm ERR!`, `ERR_PNPM_*`).

Identical errors (for example a compiler line repeated as a GitHub error
annotation) are deduplicated by a stable fingerprint over class, file, code
and normalized message, and occurrences are counted. Output is sorted
deterministically and bounded by `maxDiagnoses`.

When no recognized failure pattern is present, the analyzer returns
`status: "unknown"` with an explicit `reason` (`empty_log`,
`failure_marker_without_diagnosable_error`, or
`no_recognized_ci_failure_patterns`) and an empty `diagnoses` array. It does not
guess a cause from prose.

## Fixup staging

`stageFixup` (`src/triage/stage.ts`):

1. Analyzes the log; an unknown log returns `status: "unknown"` and creates no
   branch or worktree.
2. Creates a temporary git worktree on a new local branch
   `triage/fixup-<fixupId>` from the resolved base commit.
3. Runs a fixer inside that worktree. The default `ruleBasedFixer` only applies
   small deterministic fixes:
   - an undefined identifier that is a one-edit typo of a declared identifier
     in the same file (substitution, insertion, deletion or adjacent swap);
   - an undefined identifier exported by exactly one sibling project file
     (adds the relative import);
   - trailing whitespace reported by a linter.
   A caller can supply a scripted `fixer` hook through the exported API; it
   receives a context with worktree-contained `readFile`, `writeFile` and
   `listFiles` helpers.
4. If the fixer declines or produces no changes, returns `status: "no_fix"`
   and cleans up the temporary branch/worktree.
5. Otherwise commits locally with sign-off, records the diff, diff SHA-256 and
   changed files, and returns `status: "staged"` with a **pending** approval
   record bound to `fixupId`, `branch`, `commitSha` and `diffSha256`.

## Approval gate and no-push guarantee

`applyApprovedFixup` performs only a local fast-forward merge into the base
branch. It refuses to act (`applied: false`) unless the supplied approval
record is `approved`, names a non-empty `decidedBy`/`decidedAt`, and matches the
staged fixup's id, branch, commit, diff digest and deterministic approval id.
Pending, rejected, mismatched or malformed approvals are blocked and audited.
Use `decideFixupApproval` to record an explicit human decision.

Every git invocation goes through `runTriageGit`, which allows only local
subcommands (`rev-parse`, `worktree`, `branch`, `add`, `commit`, `diff`,
`status`, `ls-files`, `merge`). `push`, `fetch`, `pull`, `remote`, `ls-remote`,
`clone` and other network/rewriting commands are rejected before spawning.
Both `stageFixup` and `applyApprovedFixup` always report `pushed: false`.

## Audit trail

Each stage/apply attempt appends strict JSONL entries to the audit file:
`triage.diagnosis`, `triage.fixup_unknown`, `triage.fixup_no_fix`,
`triage.fixup_error`, `triage.fixup_staged`, `triage.fixup_apply_blocked` and
`triage.fixup_applied`. Entries include hashes, ids and reasons, never file
bodies or secrets.

## Verification

```bash
npx vitest run src/triage/__tests__/analyze.test.ts \
  src/triage/__tests__/stage.test.ts \
  src/cli/subcommands/__tests__/triage.test.ts
npx tsc --noEmit -p tsconfig.json
```
