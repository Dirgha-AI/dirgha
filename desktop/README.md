# Dirgha Desktop (v2.1.2)

Dirgha Desktop is the native **Tauri v2 workbench** for Dirgha. It provides an interactive visual client for Dirgha agents, sessions, models, skills, git review, terminal execution, and Lokahi capability gate approvals.

Desktop is a visual client that connects directly to the Dirgha daemon and native Rust kernel (`crates/native-host`).

> **Support scope:** the Linux native launch-to-receipt smoke is proven
> (`docs/release/desktop-native-e2e.md`). Full desktop RPC parity is still in
> progress; see `docs/KNOWN-LIMITS.md` for the measured coverage.

---

## Capabilities

* **Interactive Coding & Chat:** Run agents in one-shot, iterative chat, or fleet worktree mode.
* **Monaco Editor Integration:** In-window code inspection, diffing, and editing powered by Monaco Editor (`@monaco-editor/react`).
* **Streaming Terminal:** Embedded xterm emulator (`@xterm/xterm`) for command execution and live agent output.
* **Lokahi Gate & Human Approvals:** Visual popups for human-in-the-loop `S2` approval tickets and irreversible action confirmations from one configured trusted approver.
* **Provider Switcher:** Switch between supported LLM providers, BYOK endpoints, or local Ollama / GGUF models.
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
* Responsive screenshots of Settings search at 320 / 768 / 1440 widths
  remain to be captured in the evidence pass.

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

Releases are cut from a `desktop-v*` tag by `.github/workflows/release-desktop.yml`.
The pipeline **fails closed**: a tag build never produces an unsigned installer.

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
