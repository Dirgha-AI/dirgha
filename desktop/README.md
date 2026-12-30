# Dirgha Desktop (v2.2.10)

Dirgha Desktop is the native **Tauri v2 workbench** for Dirgha. It provides an interactive visual client for Dirgha agents, sessions, models, skills, git review, terminal execution, and Lokahi capability gate approvals.

Desktop is a visual client that connects directly to the Dirgha daemon and native Rust kernel (`crates/native-host`).

> **Support scope:** the Linux native launch-to-receipt smoke is proven
> (`docs/release/desktop-native-e2e.md`). The desktop app-server implements all
> 85 called RPC methods locally (`app_server/rpc/` for the 70 previously
> delegated methods); the vendored core services remain the state/execution
> engine. Real app-server tool steps are evaluated by the bundled
> `dirgha-native-host` gate and carry a canonical `dirgha.decision-receipt/1`
> receipt on the item; the native e2e stub remains simulated test evidence.
> See `docs/KNOWN-LIMITS.md` for the measured coverage.

---

## Capabilities

* **Interactive Coding & Chat:** Run agents in one-shot, iterative chat, or fleet worktree mode.
* **Task/agent manager:** One grouped view across every open workspace root with
  task status, worktree/branch, model, tokens, last activity, spawn/stop/attach
  over an injectable runner, and per-task local persistence.
* **Opt-in Editor Ghost Text:** Settings → General → Editor ghost text enables a Monaco `InlineCompletionsProvider` backed by the app-server `editor/complete` endpoint and your configured Agent model (BYOK or local). Off by default; debounced, cancellation-safe, bounded to an 800 ms latency budget, persisted via `settings/update`, and sends no telemetry. Tab accepts a suggestion, Esc dismisses it.
* **Artifacts & Media Browser:** Workflow outputs grouped by the turn that produced them (newest first, collapsible, refreshable in place) with dedicated renderers for Markdown, images, PDF, video and sandboxed HTML, plus per-artifact download and copy-path actions.
* **Monaco Editor Integration:** Lazy-loaded Monaco workbench with multi-tab editing (per-tab dirty dots and confirm-on-close), a breadcrumb path, an Inspector file tree, Save/Discard via `file/write`, and a read-only banner that disables edits for untrusted folders.
* **Editor LSP Navigation:** Go-to-definition (`F12` / `Cmd`-click), references (`Shift+F12`) and document/workspace symbol quick pick (`Ctrl/Cmd+Shift+O`) over an argv-only language-server manager; see `docs/DESKTOP-LSP.md` for the process-adapter requirement.
* **Streaming Terminal:** Embedded xterm emulator (`@xterm/xterm`) for command execution and live agent output.
* **Lokahi Gate & Human Approvals:** Visual popups for human-in-the-loop `S2` approval tickets and irreversible action confirmations from one configured trusted approver.
* **Notifications & Tray:** Local notification center for approvals, finished runs and errors, with per-category switches, quiet hours and deep links back to the exact thread; the native tray coordinates background Sessions while the window is hidden.
* **Provider Switcher:** Switch between supported LLM providers, BYOK endpoints, or local Ollama / GGUF models.
* **One-click local model setup:** Settings → Models checks RAM, cores and GPU, detects Ollama / llama.cpp / LM Studio, recommends the strongest model that fits, downloads it with progress and cancellation, verifies the connection and makes it the default agent model — or explains the next step (install Ollama, start it, connect an existing server, or use a cloud key).
* **Settings Search & Navigation:** Cross-section search across section labels, card descriptions, keywords, and setting keys, with results grouped by section, arrow/Enter keyboard navigation, an explicit empty state, breadcrumbs, and hash deep links. `Ctrl+,` / `Cmd+,` opens Settings from anywhere; `/` focuses the search field unless you are already typing in a control. Unavailable sections remain indexed and land on their honest placeholder.

### Settings search and deep links

* Search matches labels, descriptions, human keywords, and setting keys
  (for example `savvy`, `policy`, `theme`, `language`, `models`, or
  `security.accessPreset`). Selecting a card result navigates to its
  section, focuses the card, and highlights it until the next navigation.
* Deep links use `#settings/<section>` or `#settings/<section>/<anchor>`
  (for example `#settings/general/settings-savvy`); legacy `models` and
  `agent-presets` ids normalize to their current sections. The hash is kept
  in sync while the dialog is open and cleared on close.
* Unavailable sections (Policy, Identity & access, Members, Billing,
  Activity, Audit log, Git & PRs) are still searchable and resolve to the
  "Not available yet" placeholder rather than a dead end.
* Responsive captures of Settings search exist at 320 / 768 / 1440 widths
  (light and dark): see `desktop/evidence/responsive-matrix/INDEX.md` and
  `desktop/evidence/settings-search/README.md`.
* **Browser-use preview:** Inspect a localhost page in the inspector, watch the agent drive it step by step, take over or stop, and keep the console log and a screenshot artifact.
* **Command Palette:** `Ctrl/Cmd+K` searches actions, destinations, settings, workspace files and Sessions with keybinding hints; backed by a typed command registry with explicit disabled reasons, plus debounced, ranked file and Session providers (bounded results; selecting a file opens it in the workbench, selecting a Session switches to it).
* **Unified Review Surface:** the Changes tab renders every changed file in one scrollable multibuffer with sticky file headers, collapsible sections, persisted split/unified diff view, per-hunk Accept/Reject, context expansion, and Next/Previous change navigation with full keyboard support.

---

## Browser use (inspector ▸ browser)

The browser tab embeds a page preview and, when a page bridge is connected,
lets the agent drive it while you watch.

* **Preview:** an iframe in the web build. The renderer is a prop
  (`BrowserPreviewRenderer`), so tests mount a fake page and a native build can
  swap in a webview without touching the panel.
* **Origin policy:** only `localhost`, `*.localhost`, `127.0.0.1` and `[::1]`
  load by default. Anything else must be named in the allowlist; a refused URL
  shows the origin and the reason instead of a blank frame.
* **Agent control:** while the agent is driving, a banner names the target and
  the current step. **Take over** pauses the loop and hands you the page;
  **Resume agent** continues. **Stop** ends the run and leaves the page loaded.
* **Console:** messages stream from the bridge with their level; the newest
  200 are kept.
* **Artifacts:** Stop or Capture screenshot saves a PNG (inline base64) with the
  URL, title, time, size, dimensions, steps run, console log and last error.

The bridge contract is `BrowserBridge` in
`src/features/browser/browserBridge.ts`. The desktop shell does not ship a
webview bridge yet, so the tab is preview-only there and says so; the panel's
control, console and artifact flows are exercised against a fake bridge in
`src/features/browser/BrowserUsePanel.test.tsx`.

### Artifacts & media browser

The Artifacts inspector tab lists a thread's generated outputs grouped by
turn (newest group first, each group collapsible). **Refresh** re-reads
`artifact/list` and merges new rows in place, so scroll position, collapsed
groups and the open preview survive it; live thread events merge the same way.

Previews are chosen by media type: Markdown renders as Markdown, images as
`<img>` data URLs, PDF as an `<embed>` with an honest fallback link, video as a
`<video>` element, and HTML inside an `<iframe sandbox="allow-scripts">`.
The sandbox deliberately never includes `allow-same-origin` (the combination
with `allow-scripts` would let the frame remove its own sandbox), so generated
HTML cannot reach the app's window, node bridge, storage or RPC runtime.
Unknown types fall back to a notice naming the media type plus their text
content when there is one, never a blank pane. Reads are bounded at 128 KiB,
so a huge artifact stops paging instead of being pulled into the renderer.

**Download** produces the artifact's own MIME type with a sanitized filename
(directory components, control characters and Windows-reserved names are
neutralised), and **Copy path** puts `storagePath` on the clipboard.

---

## Development

Requires Node.js 22+, Rust toolchain, and Microsoft Edge WebView2 on Windows.

```bash
cd desktop
npm install
npm run dev           # Start Vite frontend in development mode
npm run tauri         # Launch native Tauri v2 desktop window
npm run build:web     # Build static frontend bundle
npm run tauri:build   # Build standalone native installer (.msi / .exe)
```

---

## Release builds (Tauri)

Releases are cut from a `desktop-v*` tag (production signed) or a
`desktop-preview-v*` tag (unsigned preview with a signed updater manifest) by
`.github/workflows/desktop-release.yml`. The production pipeline **fails
closed**: a `desktop-v*` tag build never produces an unsigned installer.
Unsigned previews are an explicit separate tag prefix that requires only the
Tauri updater signing key; see the first-run and verification steps in
[`docs/desktop/RELEASE.md`](../docs/desktop/RELEASE.md). The full runbook
(manifest/update-feed format, exact offline dry-run commands, secrets,
proven-vs-unproven matrix and gap list) is in
[`docs/desktop/RELEASE.md`](../docs/desktop/RELEASE.md).

### Production prerequisites (exact secrets)

`desktop/scripts/validate-release-environment.py` runs before anything is
built and aborts the job when any required credential is absent. Every
platform build needs:

| Secret | macOS | Windows | Linux |
| --- | :---: | :---: | :---: |
| `TAURI_SIGNING_PRIVATE_KEY` | required | required | required |
| `TAURI_UPDATER_PUBLIC_KEY` (public; may also be a repo variable) | required | required | required |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | required | — | — |
| `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | — | required | — |
| `LINUX_GPG_PRIVATE_KEY`, `LINUX_GPG_KEY_ID`, `APPIMAGETOOL_SIGN_PASSPHRASE` | — | — | required |

Production builds also always build the Python app-server sidecar (requires
Python 3.12 on the runner) and then verify the finished installers with
`desktop/scripts/verify-release-bundle.py` (signature and, on macOS,
notarization checks included) before `SHA256SUMS.txt` is attached. Production
bundle formats are DMG (macOS), AppImage (Linux), and NSIS (Windows). `.deb`
is deliberately excluded until Debian signing and verification are wired.

> **Not yet proven:** signed and notarized desktop installers have **not**
> been produced by a credentialed tag run yet. Until a `desktop-v*` tag run
> succeeds end-to-end (validate → configure → build → verify → checksums),
> treat signed desktop distribution as unproven. The workflow now generates
> and validates the updater overlay and imports the Windows PFX into a
> certificate-thumbprint overlay; those paths still require a credentialed
> runner to prove them. See `docs/KNOWN-LIMITS.md` for remaining limits.

### Unsigned preview releases (`desktop-preview-v*`)

No paid certificates are required for a preview. `desktop/scripts/validate-release-environment.py --platform <macos|windows|linux> --preview`
requires only `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_UPDATER_PUBLIC_KEY`; the
platform certificate requirements (`APPLE_*`, `WINDOWS_CERTIFICATE*`,
`LINUX_GPG_*`, `APPIMAGETOOL_SIGN_PASSPHRASE`) are skipped and the validator
names what stays unsigned. The workflow still builds the sidecar, verifies the
bundles, writes `SHA256SUMS.txt`, generates the manifest and updater feed, signs
both with the updater key, and attaches them plus `updater.pubkey` and GitHub
build provenance attestations to the draft release.

Preview installers are **unsigned** (no Windows Authenticode, macOS Developer
ID/notarization or Linux GPG/AppImage signature). First-run steps:

- **Windows:** SmartScreen → **More info → Run anyway**.
- **macOS:** right-click the app → **Open**, or
  `xattr -d com.apple.quarantine /Applications/Dirgha.app`.
- **Linux:** the AppImage needs FUSE 2 (`fusermount` from `libfuse2`; on
  Debian 13 trixie the package is `libfuse2t64`). Without it, run
  `./Dirgha_2.2.10_amd64.AppImage --appimage-extract-and-run`. The app-server
  state lives in `${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state`
  and persists across launches in both modes.

Verify downloads with `sha256sum -c SHA256SUMS.txt` (or `shasum -a 256 -c`),
the signed manifest via `node desktop/scripts/verify-updater-signature.mjs
--manifest release-manifest.json --feed latest.json --artifacts-dir .`, and
`gh attestation verify <installer> --repo Dirgha-AI/dirgha`. The signed
`release-manifest.json` and `latest.json` are the feeds the desktop update card
and Tauri updater verify against `updater.pubkey`. Full details:
[`docs/desktop/RELEASE.md`](../docs/desktop/RELEASE.md).

### Unsigned drafts (manual runs only)

Runs started manually (`workflow_dispatch`) default to the same production
path. To build **unsigned draft installers for smoke testing only**, a
human must explicitly set `allow_unsigned_draft: true` on a non-tag ref.
Tags always (and silently bypass no path) take the production route. Draft
artifacts are unsigned, may be sidecar-free, and must not be distributed.

### Manual promotion

Releases are always created as **drafts**. After inspecting the verified
installers and `SHA256SUMS.txt`, a human promotes the release:

```bash
gh release edit "$RELEASE_TAG" --draft=false
```

No workflow publishes a final desktop release automatically.

## Editor next-edit suggestions

The file editor supports opt-in next-edit suggestions: after an edit, a pure
deterministic ranker scores likely next locations (renames, symbol matches,
import -> usage, test <-> implementation pairs) and shows a ghost diff that
applies only on Tab/Accept. The shared
`editor.inlineCompletions.enabled` setting gates it alongside inline ghost
text, and every prediction is aborted after the latency budget (800 ms
default). See `docs/desktop-next-edit.md` for what works and what remains.
