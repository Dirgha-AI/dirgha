# Releases

Dirgha ships as **one release train**. The `@dirgha/code` package version and
its `vX.Y.Z` git tag name the train; module repositories and bundled packages
record their own versions in [`modules.manifest.json`](../modules.manifest.json)
instead of creating parallel product release trains.

## Release train

- **Version source:** `package.json` `version` is the train version. Tags use
  `vX.Y.Z` and match that version. Never move a published tag to reconcile
  versions — cut a new patch release.
- **Semantic versioning:** patch for fixes and packaging/docs-only changes,
  minor for backward-compatible features, major for breaking changes.
- **One install path:** `npm install -g @dirgha/code` (Node.js 22+). Module
  install hints live in the manifest and in [`docs/MODULES.md`](MODULES.md).
- **Separate modules install from their own package:** `pip install lokahi`
  (Dirgha Guard) and `pip install dirgha-savvy` (Dirgha Computer Use);
  `@dirgha/arniko` 0.3.0 (Dirgha Scan) is prepared with the npm publish
  pending — until it publishes, install it from source
  (`github.com/Dirgha-AI/arniko`, `pnpm link --global`). `dirgha modules`
  detects them; Dirgha does not auto-install or start them.
- **Changelog:** every release adds a dated `## [X.Y.Z] - YYYY-MM-DD` section
  at the top of [`CHANGELOG.md`](../CHANGELOG.md), generated at release time
  from the titles of the pull requests merged since the last tag. Pull requests
  do not edit `CHANGELOG.md`; a pull request title names the user-visible
  change that the release notes will carry.
- **Compatibility:** the tested combination of modules, upgrade order and
  explicit non-claims live in
  [`docs/compatibility/README.md`](compatibility/README.md) and its dated
  manifest (`docs/compatibility/manifest-YYYY-MM-DD.json`). That page is the
  compatibility pointer; do not copy version claims into marketing pages.

## How module versions are recorded

`modules.manifest.json` records each module's `status`, `version`, `source`
and `verifiedAt`:

- `version` is the version verified in this repository, or `null` when no
  version is verified.
- `source` names where a recorded version came from (`package.json`,
  `packages/lab-sdk/package.json`, the latest compatibility manifest, and so
  on). A non-null version requires a non-empty source; a `null` version
  requires `source: null` — versions are never invented.
- `verifiedAt` is the `YYYY-MM-DD` date the entry was checked.
- Known drift stays visible (for example a package ahead of its latest tag or a
  Cargo workspace at a different version). `npm run modules:check`
  cross-checks recorded versions against `package.json`, the latest
  compatibility manifest and the `packages/lab-*` packages, and fails on drift.
- When a module is released on its own schedule, record the new verified
  version and source in the same release-train change; do not move a tag.
- Historical note: tags `v2.2.4`–`v2.2.7` exist on the repository, but their
  publish workflow runs failed at `modules:check` because `modules.manifest.json`
  still recorded 2.2.3. No npm version was published for those tags; npm has
  2.2.2, 2.2.3 and 2.2.8. The gate now fails before publish when the manifest
  drifts.

## Release checklist

1. Update `package.json` and `package-lock.json` versions together, and generate
   the dated `CHANGELOG.md` section from the merged pull request titles.
2. Update `modules.manifest.json` (and [`docs/MODULES.md`](MODULES.md) if the
   module map changed); run `npm run modules:check`.
3. If compatibility was tested, add or update
   `docs/compatibility/manifest-YYYY-MM-DD.json` and the table in
   [`docs/compatibility/README.md`](compatibility/README.md).
4. Run the targeted gates:
   - `npm run modules:check`
   - `npm run release:truth` (version, manifest, naming and security-pack pointers)
   - `npm run test:modules`
   - `npx tsc --noEmit -p tsconfig.json`
   - `npm run test:conformance`
   - `npm run test:pack-hygiene`
   - `npm run test:pack` (after `npm run build`)
   - the focused CLI tests for changed subcommands
5. Verify `dirgha modules --json` reports the train version and module
   presence honestly on a clean install.
6. Tag `vX.Y.Z` and publish `@dirgha/code`. `prepublishOnly` includes lint,
   typecheck, build, `modules:check`, `test:modules`, offline tests,
   conformance and pack checks.
7. For a module npm publish (for example `@dirgha/arniko`), tag `vX.Y.Z` in the
   module repository, let its publish workflow publish with provenance, then
   update `modules.manifest.json` and add a dated
   `docs/compatibility/manifest-YYYY-MM-DD.json` in the same release-train
   change; run `npm run modules:check`.

## Deprecation

Old repository and brand names follow the deprecation policy in
[`docs/MODULES.md`](MODULES.md#deprecation-policy-for-old-repository-and-brand-names):
announce in `CHANGELOG.md`, keep aliases working for at least one minor
release, remove only with a documented replacement, and never reassign a
retired name. Published tags are immutable.
