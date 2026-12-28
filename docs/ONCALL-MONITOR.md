# On-Call Monitor Loop (`dirgha monitor`)

<!-- evidence: src/cli/subcommands/__tests__/monitor.test.ts src/monitor/__tests__/fix.test.ts src/monitor/__tests__/monitor.test.ts -->

Production/on-call triage for logs and alerts: deterministic ingestion, PII and
secret redaction before any output, root-cause grouping with burst dedupe, and
rule-based draft fix proposals staged in an isolated git worktree behind an
explicit approval gate. The monitor never pushes.

## CLI

```sh
dirgha monitor triage --file production.log --json
dirgha monitor propose --file production.log --repo ./repo --out proposals.json --json
dirgha monitor approve proposal.json --approver oncall-lead --out approval.json --json
dirgha monitor apply proposal.json --approval approval.json --repo ./repo --json
dirgha monitor rules --json
dirgha monitor push        # always refused (exit 1)
```

`propose` accepts `--worktree-root <dir>` to choose where isolated worktrees are
created and `--audit-file <path>` to override the audit JSONL destination
(default `~/.dirgha/audit/events.jsonl`).

## Ingestion and redaction

`src/monitor/ingest.ts` parses:

- JSON log lines (one object per line) and a top-level JSON array of objects.
- Plain text lines with optional leading ISO timestamps and level tokens
  (`TRACE`, `DEBUG`, `INFO`, `NOTICE`, `WARN`, `WARNING`, `ERROR`, `FATAL`,
  `CRITICAL`).
- JavaScript-style stack traces (`TypeError: ...` followed by `at ...` frames).
- Python tracebacks (`Traceback (most recent call last): ... KeyError: ...`).

Severity is taken from an explicit level when present, otherwise inferred from
message/stack keywords (`critical`, `error`, `warning`, `info`, `debug`).

Every retained string passes through `redactText`/`redactValue` before it can
reach grouping, reports, proposals, or audit entries. Redaction covers
`Authorization` headers, bearer tokens, JWTs, well-known token prefixes
(`sk-`, `ghp_`, `github_pat_`, `AKIA`, `xox*`, `AIza`), generic
`token/secret/password/api_key` pairs, emails, IPv4/IPv6 addresses, UUIDs,
SSNs, and long numeric identifiers. Placeholders such as `[REDACTED_EMAIL]`
keep grouping structure stable without retaining the original value.

Malformed JSON lines, non-object JSON lines, and lines with control/binary
characters are counted as `unparseable` with a redacted, truncated sample.
Input with no parseable events returns `status: "no_parseable_events"` and a
warning (`no parseable log events found; nothing was diagnosed`) rather than
inventing groups. Empty input returns `status: "empty"`.

## Root-cause grouping and burst dedupe

`src/monitor/triage.ts` normalizes messages (timestamps, hex values, numbers)
and fingerprints each event by error type, normalized message, and the first
application stack frame (function + normalized file path, skipping runtime
internals). Groups report:

- `occurrenceCount` — total matching events.
- `burstCount` — consecutive events of the same root cause within
  `--burst-window-ms` (default 60000 ms) collapse into one burst.
- `suppressedDuplicates` — `occurrenceCount - burstCount`.
- `firstSeen` / `lastSeen`, per-burst counts, redacted sample message, stack
  excerpt, and sources.

Groups are sorted deterministically by severity, occurrence count, then
fingerprint. `triage` output is byte-for-byte deterministic for the same input
and options.

## Draft fix proposals and approval gate

`src/monitor/fix.ts` ships built-in rules for the seeded fixture repository in
`fixtures/monitor/seed-repo`:

| Rule | Root-cause match | File | Verification |
|---|---|---|---|
| `js-undefined-retry-delay` | `TypeError ... reading 'delayMs'` | `src/retry.js` | `node test/retry.test.js` |
| `js-null-body-trim` | `TypeError ... reading 'trim'` | `src/client.js` | `node test/client.test.js` |

For each matching group, `proposeFixes`:

1. Creates an isolated git worktree on branch `monitor/fix-<fingerprint>`.
2. Applies the rule only when the expected source snippet appears exactly once.
3. Captures the unified diff and its SHA-256.
4. Runs the rule's verification command in the worktree; only `passed` proposals
   enter `draft_awaiting_approval`.
5. Appends a redacted `monitor.fix.proposed` audit JSONL entry with
   `pushed: false`.

Groups with no matching rule, or where the expected source snippet is missing
or ambiguous, are reported honestly as:

```json
{
  "status": "no_automated_fix",
  "message": "no automated fix; diagnosis only"
}
```

`approve` writes a `dirgha.monitor.fix-approval.v1` record binding the approver
to the proposal id and exact patch SHA-256. `apply` refuses unless the record
is `approved`, has a non-empty approver, matches both the proposal id and patch
hash, the patch integrity check passes, changed file paths are safe relative
paths, the proposal verification passed, and `git apply --check` succeeds. On
success it applies the patch to the repository working tree and appends a
`monitor.fix.applied` audit entry. Refusals append `monitor.fix.apply_refused`.

### Never auto-push

- `pushFix()` always returns `{ pushed: false }`; `dirgha monitor push` exits 1.
- Git invocations go through an allowlist (`worktree`, `diff`, `apply`,
  `rev-parse`, `status`, `ls-files`). `push`, `remote`, and other mutating
  remote commands are rejected.
- Proposals carry `push: { allowed: false }`.

## Fixtures and tests

- `fixtures/monitor/logs/production.log` — JSON, plain, JS stack, Python
  traceback, PII canaries, and one malformed JSON line.
- `fixtures/monitor/seed-repo` — small Node fixture repository with two
  failing assertions that the two rules fix and verify.

Targeted test commands:

```sh
npx vitest run --config vitest.offline.config.ts \
  src/monitor/__tests__/monitor.test.ts \
  src/monitor/__tests__/fix.test.ts \
  src/cli/subcommands/__tests__/monitor.test.ts
npx tsc --noEmit -p tsconfig.json
```

## Known limits

- Fix rules are deliberately fixture-scoped and rule-based; unknown root
  causes produce diagnosis only, never a generated patch.
- Applying targets the repository working tree; committing, opening a PR, and
  pushing remain manual steps after approval.
- Redaction is pattern-based; it reduces common PII/secret exposure but is not
  a substitute for keeping raw production logs out of shared storage.
