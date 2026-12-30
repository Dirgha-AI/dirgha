# Runbook: cut a release

<!-- evidence: src/cli/subcommands/__tests__/release.test.ts src/release/__tests__/planner.test.ts -->

Use this to ship `@dirgha/code` (the release train). The authoritative rules
live in [RELEASES.md](../RELEASES.md); this is the step-by-step.

## Before you start

- You are on an up-to-date `main` with a clean working tree.
- Node 22+ and npm 11 (`npm ci` uses the committed lockfile).
- The CI gate for the commit you are about to tag is green at the exact head
  (`.github/workflows/ci-fast.yml`: lint, typecheck, unit, drift, secret-scan,
  review-guard).

## 1. Build and run the offline gates

```bash
npm ci
npm run lint
npx tsc -p tsconfig.json --noEmit
npm run build
npm test                       # offline unit + launcher suites
npm run modules:check          # module versions vs package.json and manifests
npm run release:truth          # version, manifest, naming, security-pack pointers
```

A red gate is a stop: fix it on a branch, merge after CI and an independent
review, then start again.

## 2. Plan the release (dry run)

```bash
dirgha release plan --repo .
```

`dirgha release` never tags, pushes, publishes or deploys on its own. It
derives the next semver version from conventional commits since the last tag
(`feat` minor, `fix`/other patch, `!` or `BREAKING CHANGE:` major) and lists
every gated step with its approval requirement. To authorise one gated step
for one exact target:

```bash
dirgha release approve --repo . \
  --action <tag|push|publish|deploy> \
  --target <exact target, e.g. v2.2.11> \
  --release-version <x.y.z> --approver <id>
```

Approvals are local, digest-bound and expire; `dirgha release execute --step
<id>` exits 3 when a step has no valid approval. See
[RELEASE-CAPTAIN.md](../RELEASE-CAPTAIN.md).

## 3. Bump the version

1. Update `package.json` **and** `package-lock.json` to the same version.
2. Move the `## [Unreleased]` entries in `CHANGELOG.md` into a new dated
   section at the top: `## [X.Y.Z] - YYYY-MM-DD`.
3. If a module changed, update `modules.manifest.json` (and
   [MODULES.md](../MODULES.md) if the module map changed) and run
   `npm run modules:check`. If compatibility was tested, add
   `docs/compatibility/manifest-YYYY-MM-DD.json` and update the table in
   [compatibility/README.md](../compatibility/README.md).
4. Commit the bump, open the PR, get CI green at the exact head and an
   independent review, then merge.

## 4. Tag and publish

```bash
git checkout main && git pull --ff-only
git tag vX.Y.Z <merged-head-sha>
git push origin vX.Y.Z
```

`.github/workflows/publish.yml` runs on `v*` tags. It refuses to publish
when the tag and `package.json` version differ, so the tag must point at the
commit you mean to ship. Jobs: `publish-npm` (npm trusted publishing via OIDC,
no long-lived npm token), `github-release`, `build-wasm`, `build-sbom`,
`build-cli-standalone`, and `build-native`. The Linux `build-native` leg runs
`cargo test --workspace`; the Windows leg builds and checksums the binary only
(the workspace tests are skipped there with `if: matrix.label != 'windows-x64'`
because they hung on windows-latest).

Never move or re-tag a published version. To undo a bad release, cut the next
patch version; if the package itself is wrong, `npm deprecate` it and ship the
fix.

## 5. Verify the release

1. Watch the workflow run to completion:
   `gh run list --workflow publish.yml --limit 5` then
   `gh run view <run-id> --log-failed` if anything is red.
2. `gh api repos/Dirgha-AI/dirgha/actions/runs/<id>/jobs` for per-job conclusions
   (a failed job's log can be truncated).
3. Confirm the published version: `npm view @dirgha/code version`.
4. Install the train on a clean machine and check it starts:
   `npm install -g @dirgha/code && dirgha --version && dirgha doctor`.

## 6. Close the loop

- Record the release (version, head SHA, workflow run, who approved) in the
  team's release log.
- If a gate or workflow failed, write down what failed and the fix, and add a
  test or a gate change so it cannot fail silently next time.

## Common traps

- **Stale tag.** The tag sat on an old commit; `package.json` was bumped on a
  later one. Tag the merged head SHA explicitly.
- **Lockfile drift.** `npm sbom` and `npm ci` trust the committed lockfile; a
  drifted `package-lock.json` fails the SBOM leg. Run `npm ci` before
  committing the bump.
- **Manifest drift.** `modules.manifest.json` records the train version; a
  mismatch fails `modules:check` before publish.
- **Truncated logs.** `gh run view --log` can truncate — check the jobs API
  before concluding a job passed.
