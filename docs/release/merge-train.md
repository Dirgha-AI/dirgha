# Merge-train planner

`scripts/merge-train.mjs` answers one question before an owner-gated merge
session: **given the open PR queue, what will actually merge cleanly, in what
order, and what will fight back?**

It simulates the train locally against a throwaway clone of the base branch -
never against the real branches or the remote - and turns the result into a
markdown plan plus an optional JSON file.

## Safety model

- The source repository is only read (`git clone`, `git rev-parse`). Branches,
  refs, the index and the working tree are never modified; the test suite
  asserts this by snapshotting `for-each-ref`, `HEAD` and `status` before and
  after a run.
- Every merge happens in a scratch clone created with `--shared` (objects are
  borrowed through alternates, so the clone is cheap) and removed at the end
  unless `--keep-scratch` is passed.
- Nothing is pushed, fetched or written back. `origin` is never contacted.

## Usage

```bash
# The complete branch list, richest form (number/title/body feed stack detection)
gh pr list --repo Dirgha-AI/dirgha --state open --limit 100 \
  --json number,headRefName,createdAt,mergeable,title,body > /tmp/prs.json

# Full plan, oldest PR first, written to a report file
node scripts/merge-train.mjs --repo . --branches /tmp/prs.json --oldest-first \
  --scratch /tmp/merge-train --out SPRINTS/reports/merge-train-plan.md \
  --json /tmp/merge-train-plan.json

# Bounded dry run - simulate 10 branches, write nothing
node scripts/merge-train.mjs --repo . --branches /tmp/prs.json --limit 10 --dry-run

# Plain list, comma list or stdin also work
node scripts/merge-train.mjs --branches feat/a,feat/b --repo .
gh pr list ... --json headRefName | node scripts/merge-train.mjs --branches - --repo .
```

### Input formats

- **gh JSON**: an array of PR objects (or `{ "prs": [...] }`). Recognised
  fields: `number`, `headRefName`, `title`, `body`, `createdAt`, `mergeable`,
  `baseRefName`; unknown fields are ignored.
- **Plain text**: one branch per line, optionally annotated:
  `feat/foo`, `feat/foo #129`, `#129 feat/foo some title`. Lines starting with
  `#` followed by a word are comments; `#123` is a PR number.
- **Comma list**: `--branches feat/a,feat/b`.
- Duplicate branches are collapsed (the first entry wins, missing metadata is
  filled from later ones).

### Options

| Flag | Meaning |
| --- | --- |
| `--repo <path>` | source git repository or worktree (read-only, default cwd) |
| `--branches <src>` | repeatable branch source (file, list, `-` for stdin) |
| `--base <ref>` | base ref to merge into (default `main`) |
| `--scratch <path>` | scratch clone location; must be empty/nonexistent, removed afterwards |
| `--limit <N>` | analyse at most N branches; the rest are listed as skipped |
| `--oldest-first` | sort by `createdAt` before `--limit` (recommended for a real queue) |
| `--out <file>` | write the markdown plan (default: stdout) |
| `--json <file>` | also write the machine-readable plan |
| `--dry-run` | simulate and print, write no files |
| `--keep-scratch` | keep the clone for inspection |
| `--no-ancestry` | explicit stack notes only (no commit-ancestry detection) |
| `--verbose` | progress lines on stderr |

Exit code `0` means a plan was produced - conflicts are data, not failures.
`1` means a usage or git error.

## How the simulation works

Branches are merged in input order into `base` inside the scratch clone with
`git merge --no-commit --no-ff`:

- **clean** merges are committed and stay in the simulated main, so the next
  branch is tested against the accumulated train;
- **conflicting** merges are recorded (all unmerged paths) and aborted, so one
  conflict never stops the analysis of the remaining branches;
- a branch already contained in the simulated main is reported as
  `clean (already merged)`;
- a branch that is not present in the clone is reported as `missing ref`
  (fetch it and rerun);
- a non-conflict merge failure (e.g. an untracked file would be overwritten)
  is reported as `merge error` with the git message.

Because the simulated main does not advance past a conflict, interactions
that only appear *after* a conflict is resolved stay hidden. That is why the
plan recommends resolving the dominant file once per batch and rerunning.

## Stack detection

Two independent signals, de-duplicated with PR notes winning:

1. **Explicit notes** in the PR title/body: `stacked on #129`,
   `depends on #12`, `based on #7`, `on #129`, `after #133`, `blocked by #3`,
   `parent #4`, ...
2. **Commit ancestry**: for each branch, `git rev-list base..tip` is walked;
   if another branch's tip appears in it, that branch is a parent. This is
   linear in the number of branches and catches stacks with no note.

Stack order is a stable topological sort (parents before children, input
order as tie-break). Cycles are reported in the plan instead of dropped.

## Output

`SPRINTS/reports/merge-train-plan.md`-style markdown with:

- **Summary** - clean / conflict / missing / error / skipped / blocked counts,
  stack edge count and distinct conflict files.
- **Recommended merge order** - stacked chains base-first, then clean merges,
  then conflicts grouped by their primary (hottest) conflicting file, with
  dependents blocked by a conflicting parent called out.
- **Per-branch status** - every branch with its PR number, status, stack
  neighbours and conflicting files.
- **Conflict hot spots** - files causing the most conflicts, and which
  branches hit them. Resolve a hot spot once at the top of its group and
  rebase the rest.
- **Blocked dependents** - branches waiting on a conflicting parent.
- **Notes** - heuristics, missing refs, batch advice and limit reminders.

## Tests

```bash
node --test scripts/merge-train.test.mjs
```

The suite builds synthetic git repositories in the temp directory and covers
input parsing (gh JSON, plain lists, CLI args), explicit and ancestry stack
detection, topological ordering, conflict grouping/hot spots, a full
end-to-end train, the bounded limit, dry-run output suppression and source-repo
immutability.
