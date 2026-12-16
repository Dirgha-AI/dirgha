# Desktop native end-to-end smoke

The native smoke drives the real Tauri release binary through `tauri-driver` and
`WebKitWebDriver`. It does not use Playwright's browser host as a substitute.

## Status

The harness passes on Linux (`dirgha-server`, Ubuntu 24.04, WebKitGTK 2.52.6):
the release Tauri binary built through `npm run tauri -- build --no-bundle`,
launched under `tauri-driver` + `WebKitWebDriver` + Xvfb, created a Session,
submitted a Turn, approved one gated write, rendered the recorded receipt
marker, and wrote a simulated receipt artifact whose action digest verified.
The run used the deterministic local stdio stub; no production model, network,
or product tool executed. Windows remains unsupported for this native harness.

## Prerequisites (Linux)

Use a Debian/Ubuntu-class host with:

- Node.js 22.6+ and npm
- Rust stable and Cargo
- Tauri's Linux build dependencies
- `tauri-driver`
- `WebKitWebDriver`
- `xvfb` when no display is available

Example Ubuntu setup:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential pkg-config libssl-dev libgtk-3-dev librsvg2-dev \
  libayatana-appindicator3-dev libwebkit2gtk-4.1-dev \
  webkit2gtk-driver xvfb
cargo install tauri-driver --locked
```

`tauri-driver` is a Cargo binary; there is no npm package to add to the lockfile.
The desktop dev dependency added for this harness is `@playwright/test` 1.59.1,
matching the root lockfile's Playwright version.

## Run

From `desktop/`:

```bash
npm ci
node scripts/run-native-e2e.mjs --rebuild
```

The single entry point:

1. Checks the platform and prerequisites.
2. Re-execs itself under `xvfb-run -a` when Linux has no display.
3. Runs `npm run build:web` when the frontend or release binary is missing, or when
   `--rebuild` is supplied.
4. Runs `node scripts/prepare-sidecar.mjs` to remove the absent optional sidecar
   resource for the stub build, then restores `tauri.conf.json` after the run.
5. Runs `npm run tauri -- build --no-bundle` so Tauri embeds the production
   `frontendDist` bundle instead of the development URL.
5. Creates an isolated `HOME`, XDG directories, workspace, and evidence directory
   under `desktop/test-results/native/run-*`.
6. Starts `tauri-driver` on free loopback ports.
7. Runs the Playwright `native` project.
8. Stops the driver process group and writes a machine-readable result.

Options:

```bash
# Reuse an existing release binary.
node scripts/run-native-e2e.mjs --skip-build

# Validate only the stdio stub; this never starts a native window.
node scripts/run-native-e2e.mjs --stub-self-test
```

To force Xvfb even when a display variable is present:

```bash
DIRGHA_NATIVE_E2E_FORCE_XVFB=1 node scripts/run-native-e2e.mjs --rebuild
```

## Flow under test

`desktop/e2e/native.spec.ts` performs this sequence in the native window:

1. Create a WebDriver session with `browserName: "wry"` and the release application
   path in `tauri:options.application`.
2. Wait for the WebKit frame, assert the page exposes
   `window.__TAURI_INTERNALS__`, and is WebDriver-controlled.
3. Wait for the seeded trusted workspace rendered by the app.
4. Wait for the seeded trusted workspace, create one Session through the UI, and
   submit one prompt.
5. Wait for the gated write request and click **Allow once**.
6. Wait for the recorded receipt marker in the conversation.
7. Read the artifact from disk, verify its action digest, and save native evidence.
8. Quit the WebDriver session, which closes the app.

The stub is launched through the existing production environment override
`DEEPCODE_APP_SERVER_PATH`; no product test hook or product source change is used.
It implements only the RPC methods needed for this flow and labels its state and
receipt with `simulated: true` and `source: "native-e2e-stub"`.

## Artifacts

All native artifacts stay under `desktop/test-results/native/`:

```text
run-*/
  result.json                 orchestrator status, commands, prerequisites, paths
  playwright-results.json     Playwright JSON report
  playwright.log              Playwright stdout/stderr
  playwright-artifacts/
    native-ready.png          native window before the turn
    native-approval.png       native approval card
    native-approved.png       receipt visible after approval
    native-evidence.json      IPC, Session, approval, artifact, and receipt evidence
  tauri-driver.log            driver stdout/stderr
  stub-requests.jsonl         local stub RPC trace
  stub-state.json             final stub state
  native-receipt.json         simulated receipt artifact copied from the run
```

`latest.json` points at the most recent native run. A blocked prerequisite check
writes `result.json` with `status: "blocked"` and exits with code 2.

## What a pass proves

- The release Tauri binary builds and launches a native window on Linux.
- Tauri IPC is exposed in the native window and the production sidecar launcher
  accepts `DEEPCODE_APP_SERVER_PATH` (proven by the seeded workspace rendering).
- The native WebKit WebDriver can locate and operate the real UI.
- The UI can create a Session, submit a Turn, approve one gated action, render the
  resulting receipt state, and show the evidence artifact.
- The local stub's stdio RPC, event replay/live notification, approval, artifact,
  and action-digest path is internally consistent.

## What a pass does not prove

- No production App Server, real model, network service, or product tool runs.
- The receipt is simulated test evidence, not a production signature or a claim
  that Lokahi policy evaluated a real action.
- Installer, code-signing, notarization, updater, and packaged-resource behavior
  are outside this smoke.
- macOS and Windows native automation are outside this Linux harness.
- A web-host Playwright pass is never reported as native success.

## Linux acceptance command

After the harness commit is available in the server checkout:

```bash
cd /root/dirgha-test/dirgha
git checkout <harness-commit>
cd desktop
npm ci
node scripts/run-native-e2e.mjs --rebuild
```

The expected result is `status: "passed"` in the newest
`desktop/test-results/native/run-*/result.json`, with the three screenshots and
`native-receipt.json` present. Only after that pass should a Linux-only CI job with
a 20-minute timeout be added.

## Signed installer verification (release pipeline)

`desktop/scripts/verify-release-bundle.py` runs in the desktop release
workflow **after** the installers are built and **before** checksums are
published. It checks, per bundle (`--bundle app|dmg|deb|appimage|nsis`):

- the packaged App Server sidecar is present exactly once under `app-server/`
  and passes its `--verify-runtime` probe (strict default; production runs
  never pass `--skip-sidecar`),
- `THIRD_PARTY_NOTICES.md` and `PRIVACY_AND_DIAGNOSTICS.md` are bundled,
- signatures: macOS app/Dmg (`codesign`, plus `spctl`/`stapler` when
  `--notarized`), AppImage (`--appimage-signature` when `--signed`), NSIS
  (Authenticode via PowerShell when `--signed`). Unsigned runs skip the
  signature assertions and must be labelled as such.

Production prerequisites (exact secrets per platform) and the manual
promotion step are documented in `desktop/README.md`. Production formats are
DMG, AppImage, and NSIS; `.deb` is excluded until Debian signing and
verification are wired. The only sidecar-free/unsigned path is an explicit `workflow_dispatch` with
`allow_unsigned_draft: true` on a non-tag ref; tags are always
production-signed and sidecar-required.

### What this does not prove

- No credentialed `desktop-v*` tag run has succeeded yet, so signed and
  notarized installers are **not yet proven**; do not claim desktop signing
  or notarization works until such a run succeeds and its bundles verify.
- Windows certificate import, the release updater config overlay, Linux
  AppImage signing and macOS notarization are now wired, but still need a
  credentialed run to prove them (see `docs/KNOWN-LIMITS.md`). `.deb` remains
  excluded until Debian signing and verification are implemented.

## Windows verification limitation

The authoring host is Windows. The normal entry point was run and returned
`blocked` because the Linux native driver stack is unavailable. The stub-only
self-test passed. The existing web-mode Playwright suite was also attempted as a
sanity check; it fails before its browser flow because this checkout has no
`deepcode` Python module/worker for `desktop/e2e/web.spec.ts` (`No module named
deepcode`). That pre-existing web seam failure is not treated as a native result.
