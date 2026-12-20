# Desktop downloadable release runbook

Dirgha Desktop is packaged as a Tauri v2 application (`desktop/src-tauri/`) and
released by `.github/workflows/desktop-release.yml`. This document lists the
exact local verification commands, the signing secrets a production run needs,
what has been proven on the 2-core Linux host, and what still requires a
credentialed macOS/Windows/Linux runner.

## Release identity

| Field | Value |
| --- | --- |
| Product name | `Dirgha` |
| Identifier | `ai.dirgha.desktop` |
| Version | `2.2.3` (aligned in `desktop/package.json`, `desktop/package-lock.json`, `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/Cargo.lock`) |
| Release tag | `desktop-v2.2.3` |
| Bundle targets | macOS `dmg` + `app`, Linux `appimage`, Windows `nsis` |
| Icons | `desktop/src-tauri/icons/` (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, `icon.ico`, `icon.png`) |

Per-platform bundle targets live in `tauri.macos.conf.json`,
`tauri.linux.conf.json` and `tauri.windows.conf.json` so a local `tauri build`
on one OS never asks for another OS's bundler.

## Local verification commands (offline, no Rust/Tauri build)

Run from the repository root unless noted:

```bash
# 1. Full offline dry-run: version alignment, packaging config, manifest
#    schema, workflow contract, signing-secret report.
node scripts/desktop-release-dry-run.mjs

# 2. Same dry-run, but fail closed when production signing secrets are absent
#    (use this as a preflight before cutting a tag).
node scripts/desktop-release-dry-run.mjs --require-secrets

# 3. Packaging config + version checks individually.
node desktop/scripts/check-version.mjs
node desktop/scripts/check-version.mjs --tag desktop-v2.2.3
node desktop/scripts/check-tauri-config.mjs
# With a generated release overlay (pubkey + endpoint):
node desktop/scripts/check-tauri-config.mjs --config /path/to/updater.json --require-updater

# 4. Manifest validator + update-channel + config/dry-run tests.
cd desktop && npx vitest run src/features/settings/updates/

# 5. Desktop TypeScript check.
npx tsc --noEmit -p desktop/tsconfig.json

# 6. Existing workflow contract tests (require PyYAML for the Python one).
node --test desktop/scripts/release-contract.check.mjs
python3 -m unittest desktop/scripts/test_release_workflow.py
```

## Release manifest and update feed

The update-feed format is defined by the JSON Schema in
`desktop/release-manifest.json`:

- `schemaVersion`: `1`
- `version`: semantic version of the release
- `channel`: `stable` or `beta`
- `minSupportedVersion`: oldest version allowed to update directly
- `notesUrl`: HTTPS release-notes URL
- `publishedAt` (optional): ISO-8601 timestamp
- `platforms`: map of `macos-arm64`, `macos-x64`, `windows-x64`, `linux-x64`
  to `{ url, sha256, size, signature }` — every field is required

Validation lives in
`desktop/src/features/settings/updates/releaseManifest.ts`
(`validateReleaseManifest`). It fails closed on a missing or malformed digest,
size or signature, an unknown channel or platform, a non-HTTPS URL, a
`minSupportedVersion` newer than the release, and any version older than the
installed `currentVersion` (downgrade refusal).

`checkForUpdateFromManifest` in
`desktop/src/features/settings/updates/updateChannel.ts` wires the validator
into the desktop update-channel policy: an injected `fetchManifest` returns
the feed (no network in tests), the manifest is validated, channel acceptance
is enforced (stable sees stable only; beta sees beta and stable), then the
existing SemVer precedence, staged-rollout and consent-gated `installUpdate`
path runs unchanged.

The checked-in `plugins.updater` block in `tauri.conf.json` is an empty
placeholder (`pubkey: ""`, `endpoints: []`) — no fake URL is committed. A
release build overlays the real public key and HTTPS endpoint through
`desktop/scripts/create-release-config.py`, which reads
`TAURI_UPDATER_PUBLIC_KEY` and either `TAURI_UPDATER_ENDPOINT` or
`GITHUB_REPOSITORY` (`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`).

## Webview security and capabilities

- CSP (`app.security.csp` and `devCsp`): `default-src 'self'`,
  `script-src 'self'`, `style-src 'self' 'unsafe-inline'` (React inline
  styles), `img-src 'self' data:`, `font-src 'self'`, loopback/IPC `connect-src`
  for the local daemon, `object-src 'none'`, `base-uri 'self'`,
  `frame-ancestors 'none'`, `form-action 'self'`; no `unsafe-eval`.
- Capability `main` targets only the `main` window and grants:
  `core:default`, `dialog:allow-open`, `dialog:allow-confirm`,
  `process:allow-restart`, `updater:allow-check`,
  `updater:allow-download-and-install`. `opener:allow-default-urls` and
  `dialog:allow-message` were removed because the webview does not call those
  JS plugin APIs (opening paths goes through the Rust `open_path` command);
  `dialog:allow-confirm` was added because the confirmation dialog does.

## Required secrets for a production (`desktop-v*`) build

| Secret | macOS | Windows | Linux |
| --- | :---: | :---: | :---: |
| `TAURI_SIGNING_PRIVATE_KEY` (+ optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) | required | required | required |
| `TAURI_UPDATER_PUBLIC_KEY` (public; may be a repo variable) | required | required | required |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_SIGNING_IDENTITY` | required | — | — |
| `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | — | required | — |
| `LINUX_GPG_PRIVATE_KEY`, `LINUX_GPG_KEY_ID`, `APPIMAGETOOL_SIGN_PASSPHRASE` | — | — | required |

`desktop/scripts/validate-release-environment.py --platform <macos|windows|linux>`
runs before any build and exits non-zero naming every missing secret. The
workflow's `dry_run: true` manual dispatch runs only
`scripts/desktop-release-dry-run.mjs` offline and never requires secrets; it
prints which signing secrets are absent so the gap is explicit.

## Workflow (`desktop-release.yml`)

- Trigger: push tag `desktop-v*`, or manual `workflow_dispatch` (`tag`,
  `build_sidecar`, `allow_unsigned_draft`, `dry_run`).
- Matrix: `macos-latest` (`aarch64-apple-darwin`, dmg), `ubuntu-22.04`
  (appimage), `windows-latest` (nsis).
- Steps per platform: checkout → Node 24/npm 11 → Rust toolchain → release
  mode (tags always production-signed) → environment validation → updater
  overlay generation → Windows PFX import (production only) → merged config
  validation → desktop deps → version check → sidecar build → Tauri build →
  bundle verification → artifact upload.
- Final job: downloads all installers, writes `SHA256SUMS.txt`, generates
  CycloneDX and SPDX SBOMs for the locked desktop npm dependency graph
  (`npm sbom --package-lock-only`), refuses to touch a non-draft release, and
  uploads checksums + SBOMs to the draft release. Releases are always drafts;
  promotion is manual: `gh release edit "$RELEASE_TAG" --repo "$OWNER/$REPO" --draft=false`.

## Proven here vs needs a real runner

Proven on the 2-core Linux host (offline, no Rust/Tauri build):

- Version metadata alignment at `2.2.3` across package, Tauri, Cargo and lock
  files.
- `check-tauri-config.mjs` accepts the checked-in config, rejects a missing
  release updater overlay, and rejects an insecure `http://` endpoint.
- Icon files exist; per-platform bundle targets are declared; CSP directives
  and capability allowlist are enforced by tests.
- Manifest validator accepts valid manifests and rejects unknown channels,
  missing/malformed hashes, bad sizes/signatures/URLs and downgrades.
- Manifest-backed update check handles valid manifests, invalid manifests,
  downgrade refusal, channel mismatch, offline/error states and consent.
- `scripts/desktop-release-dry-run.mjs` passes offline, fails with
  `--require-secrets` when secrets are absent, and passes when all are present.
- Workflow contract tests (`desktop/scripts/release-contract.check.mjs`,
  `desktop/scripts/test_release_workflow.py`) pass after the rename.

Not proven here (requires a real macOS/Windows/Linux runner and credentials):

- Building DMG/AppImage/NSIS installers at all (no Tauri/Rust build was run).
- Code signing and macOS notarization with real certificates.
- Windows PFX import and certificate-thumbprint overlay on a Windows runner.
- Linux AppImage GPG signing on a credentialed runner.
- Sidecar packaging and `verify-release-bundle.py` against real bundles.
- `npm sbom` output on the runner (command is wired, not executed here).
- Publishing a real `release-manifest.json` instance and hosting the update
  feed at the configured endpoint.

## Honest gap list

1. No signed/notarized desktop installer has been produced yet; a credentialed
   `desktop-v*` tag run is still required.
2. The workflow does not generate or upload a release-manifest.json instance;
   the schema, validator, update-checker integration and offline dry-run are
   in place, but assembling the manifest from verified `SHA256SUMS.txt` values
   plus Tauri `.sig` files is a manual release step for now.
3. CI builds `macos-arm64` only; `macos-x64` is supported by the manifest
   schema/validator but is not in the build matrix.
4. Windows builds `nsis` only; the `msi` target is allowed by config
   validation but not built or verified by the workflow.
5. Linux `deb` is excluded until Debian signing/verification is wired.
6. SBOM covers the locked desktop npm dependencies; Rust crate SBOMs are not
   generated (no `cargo-cyclonedx` on the runner).
7. The in-app Tauri updater endpoint is intentionally unset in the checked-in
   config and only exists in the release overlay; local/dev builds report
   "This build does not configure a signed update channel."
8. `scripts/desktop-release-dry-run.mjs` mirrors the manifest schema rules in
   plain JS (it does not import the TypeScript validator); the vitest suite is
   the authoritative contract for validator behavior.
