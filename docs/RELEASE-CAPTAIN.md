# Release & Migration Captain (AV12)

`dirgha release` is a dry-run release planner and approval-gated action gate
for release work. It reads a git repository, produces a version/changelog/
migration/risk/rollout plan, and blocks every consequential step (tag, push,
publish, deploy) unless a matching approval record is present. It never
auto-tags, auto-pushes, publishes or deploys.

## Commands

```bash
# Read-only dry run: next version, changelog, migration checklist,
# risk flags and rollout steps (gated vs automatic).
dirgha release plan --repo <path> [--release-version <x.y.z>] [--json]

# Record a local, digest-bound approval for one gated action.
dirgha release approve --repo <path> \
  --action <tag|push|publish|deploy> \
  --target <exact target> \
  --release-version <x.y.z> \
  --approver <id> \
  [--ttl <seconds>] [--note <text>] [--out <file>] [--json]

# Check one rollout step. Gated steps without a valid approval exit 3.
dirgha release execute --repo <path> --step <id> \
  [--approval-file <file>] [--audit-dir <dir>] [--json]
```

Exit codes: `0` ok, `1` plan/approval error, `2` usage error, `3` step blocked.

## Plan contents

- **Next version**: semver bump from conventional commits since the latest
  semver tag (`feat` minor, `fix`/other patch, `!` or `BREAKING CHANGE:`
  major), or an explicit `--release-version` override.
- **Changelog**: entries from commits grouped into Breaking Changes, Added,
  Fixed, Changed, Tests, Docs, Chore, Other, with a rendered markdown block.
- **Migration checklist**:
  - dependency changes diffed against `package.json` at the base tag
    (added/removed/version-changed dependencies and devDependencies);
  - API surface changes (breaking commits, `src/index.*`, `src/sdk/**`,
    `packages/sdk/**`, `.d.ts`, `docs/api/**`, `protocol/**`, OpenAPI files).
- **Risk flags**: breaking changes, lockfile drift (version mismatch or
  `package.json` changed without `package-lock.json`), missing/invalid
  `CHANGELOG.md` or `package.json`, missing tests or test script, dirty
  working tree, missing CI config, and CI workflow risks
  (`pull_request_target`, write-all permissions, actions pinned to
  `main`/`master`, no visible test step).
- **Rollout steps**:
  - automatic (dry-run): `run-tests`, `typecheck`, `update-changelog`;
  - gated: `tag`, `push`, `publish`, `deploy`, each bound to an exact
    action, target and version.

## Approval model

Approval records are stored locally at `.dirgha/release-approvals.json`
inside the repository (ignored by the planner's dirty-worktree check) or in
a single file passed with `--out` / `--approval-file`. Each record binds
`{repoPath, action, target, version}` with the existing S2 action digest
(`computeActionHash` over RFC-8785 canonical JSON in
`src/safety/lokahi-conformance.ts`), plus approver identity and an expiry
(default 900s, max 3600s). An optional S2 Ed25519 approval ticket can be
attached and is verified with `verifyS2ApprovalToken` when trusted approver
keys are supplied.

Verification is fail-closed: missing, malformed, target-mismatched,
digest-mismatched, future-dated or expired approvals are refused
(`approval_expired_silence_refusal`). Every approval creation and step
evaluation is recorded in the hash-chained audit log under the `release`
kind.

## Command allowlist

The git allowlist permits read-only commands (`status`, `diff`, `log`,
`show`, `rev-parse`, `describe`, `rev-list`, `ls-files`, `ls-tree`,
`cat-file`, `blame`, `shortlog`, `name-rev`, `merge-base`, `check-ignore`,
read-only `branch`/`config`/`remote`/`tag -l`) and gates `tag` and `push`.
The release command allowlist gates `npm/pnpm/yarn/bun publish`,
`docker push`, `gh release create`, and common deploy commands (`kubectl
apply`, `terraform apply`, `helm upgrade`, `npm run deploy`, etc.). Anything
else is denied. Approved gated steps return an `approved_dry_run` result and
still never execute the command — a human runs the printed command.
