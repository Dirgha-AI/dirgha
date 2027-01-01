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
| Version | `2.2.10` (aligned in `desktop/package.json`, `desktop/package-lock.json`, `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/Cargo.lock`) |
| Release tag | `desktop-v2.2.10` (production signed), `desktop-preview-v2.2.10` (unsigned preview with signed manifest) |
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
node desktop/scripts/check-version.mjs --tag desktop-v2.2.10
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

The checked-in `plugins.updater` block in `tauri.conf.json` carries the real
minisign public key and the GitHub `latest.json` endpoint
(`https://github.com/Dirgha-AI/dirgha/releases/latest/download/latest.json`);
it is not an empty placeholder. A release build can still overlay a different
public key and HTTPS endpoint through `desktop/scripts/create-release-config.py`,
which reads `TAURI_UPDATER_PUBLIC_KEY` and either `TAURI_UPDATER_ENDPOINT` or
`GITHUB_REPOSITORY`. Until a human promotes a release, that endpoint serves
nothing; local/dev builds still report "This build does not configure a signed
update channel."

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

## Unsigned preview release (`desktop-preview-v*`)

Preview builds are a separate, explicit tag prefix: `desktop-preview-v2.2.10`
(or a manual `workflow_dispatch` with `preview: true` and
`tag: desktop-preview-v2.2.10`). The production `desktop-v*` path is unchanged
and still fails closed without every platform certificate.

`desktop/scripts/validate-release-environment.py --platform <macos|windows|linux> --preview`
(alias `--unsigned-preview`) requires only the Tauri updater signing key:

- `TAURI_SIGNING_PRIVATE_KEY` (+ `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the
  key is encrypted)
- `TAURI_UPDATER_PUBLIC_KEY`

The platform certificate credentials (`APPLE_*`, `WINDOWS_CERTIFICATE*`,
`LINUX_GPG_*`, `APPIMAGETOOL_SIGN_PASSPHRASE`) are skipped and the validator
prints what stays unsigned:

- **Unsigned:** the installers themselves — no Windows Authenticode
  signature, no macOS Developer ID signing or notarization, no Linux GPG or
  AppImage signature.
- **Signed:** the Tauri updater artifacts (`.sig` beside each updater bundle),
  `release-manifest.json` and `latest.json`, all with the same free minisign
  key the updater verifies. `SHA256SUMS.txt` lists every installer digest, and
  GitHub build provenance attestations are generated for the installers,
  checksums and signed manifest.

### First-run steps for an unsigned preview installer

- **Windows:** SmartScreen shows "Windows protected your PC". Choose **More
  info → Run anyway**.
- **macOS:** right-click the application and choose **Open**, or clear the
  quarantine flag after copying it to Applications:
  `xattr -d com.apple.quarantine /Applications/Dirgha.app`.
- **Linux:** the AppImage mounts itself with FUSE 2, so it needs `fusermount`
  from `libfuse2` (on Debian 13 trixie the package is `libfuse2t64`). Without
  it the AppImage exits before the app starts with
  `No suitable fusermount binary found on the $PATH` or
  `Cannot mount AppImage, please check your FUSE setup.` Install the FUSE 2
  package, or run the AppImage without mounting it:
  `./Dirgha_2.2.10_amd64.AppImage --appimage-extract-and-run`. The app-server
  state lives in the per-user data directory
  (`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state`), so it persists
  across launches in both modes.

### Verify a preview release

From the download directory (with a checkout of this repository for step 2):

```bash
# 1. Installer digests
shasum -a 256 -c SHA256SUMS.txt     # macOS
sha256sum -c SHA256SUMS.txt         # Linux

# 2. Signed updater manifest and feed (fails closed on a digest/signature mismatch)
node desktop/scripts/verify-updater-signature.mjs \
  --manifest /path/to/release-manifest.json \
  --feed /path/to/latest.json \
  --artifacts-dir /path/to/downloads

# 3. GitHub build provenance attestation
gh attestation verify /path/to/installer --repo Dirgha-AI/dirgha
```

`updater.pubkey` is attached to the release; the manifest, feed and their
`.sig` files verify against it. The installers are not code-signed, so
operating-system signature checks (Authenticode, `codesign`, `spctl`) are
expected to fail or warn on preview builds.

## Workflow (`desktop-release.yml`)

- Trigger: push tag `desktop-v*` (production) or `desktop-preview-v*`
  (unsigned preview), or manual `workflow_dispatch` (`tag`, `build_sidecar`,
  `allow_unsigned_draft`, `preview`, `dry_run`).
- Matrix: `macos-latest` (`aarch64-apple-darwin`, dmg), `ubuntu-22.04`
  (appimage), `windows-latest` (nsis).
- Steps per platform: checkout → Node 24/npm 11 → Rust toolchain → release
  mode (production tags stay production-signed; `desktop-preview-v*` selects
  the unsigned preview) → environment validation (`--preview` for the preview
  path) → updater overlay generation → Windows PFX import (production only) →
  merged config validation → desktop deps → version check → sidecar build (also
  required for previews) → Tauri build → bundle verification → artifact upload
  → build provenance attestation.
- Final job: downloads all installers, writes `SHA256SUMS.txt`, generates
  CycloneDX and SPDX SBOMs for the locked desktop npm dependency graph
  (`npm sbom --package-lock-only`), refuses to touch a non-draft release,
  attests the checksums and signed manifest, and uploads checksums + SBOMs +
  the signed `release-manifest.json` / `latest.json` to the draft release.
  Releases are always drafts; promotion is manual:
  `gh release edit "$RELEASE_TAG" --repo "$OWNER/$REPO" --draft=false`.

## Proven here vs needs a real runner

Proven on the 2-core Linux host (offline, no Rust/Tauri build):

- Version metadata alignment at `2.2.10` across package, Tauri, Cargo and lock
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

## Proof still missing for a signed production installer

A production `desktop-v*` tag has not been run with real credentials, so none
of the following has been demonstrated end to end yet:

- A credentialed `desktop-v*` workflow run that builds DMG + app, AppImage and
  NSIS installers on macOS, Windows and Linux runners.
- macOS Developer ID signing, hardened-runtime/entitlements audit and
  notarization stapling on the produced `.app` and `.dmg`.
- Windows Authenticode signing (PFX import, SHA-256 timestamp, certificate
  chain) on the `.exe` installer.
- Linux GPG signing of the AppImage / AppImage signature verification with the
  released public key.
- `desktop/scripts/verify-release-bundle.py` passing against the real signed
  bundles on each platform.
- A published `release-manifest.json`, `latest.json` and `.sig` files verified
  by the in-app updater against the shipped public key after the draft
  release is promoted.

## Honest gap list

1. No signed/notarized desktop installer has been produced yet; a credentialed
   `desktop-v*` tag run is still required. The `desktop-preview-v*` path
   produces installers that are explicitly unsigned.
2. The signed `release-manifest.json`, `latest.json` and `updater.pubkey` are
   attached to the draft release, but the updater feed is only served at
   `/releases/latest/download/latest.json` once a human promotes a release.
3. CI builds `macos-arm64` only; `macos-x64` is supported by the manifest
   schema/validator but is not in the build matrix.
4. Windows builds `nsis` only; the `msi` target is allowed by config
   validation but not built or verified by the workflow.
5. Linux `deb` is excluded until Debian signing/verification is wired.
6. SBOM covers the locked desktop npm dependencies; Rust crate SBOMs are not
   generated (no `cargo-cyclonedx` on the runner).
7. The checked-in `tauri.conf.json` carries the real minisign public key and
   GitHub `latest.json` endpoint; there is no live feed until a human promotes
   a draft release, and local/dev builds report "This build does not configure
   a signed update channel."
8. `scripts/desktop-release-dry-run.mjs` mirrors the manifest schema rules in
   plain JS (it does not import the TypeScript validator); the vitest suite is
   the authoritative contract for validator behavior.
9. Preview installers are not code-signed (no Authenticode, Developer ID,
   notarization, GPG or AppImage signature); users see SmartScreen or macOS
   Gatekeeper warnings and must follow the first-run steps above. SignPath
   Foundation signing for Windows is an optional later step.
