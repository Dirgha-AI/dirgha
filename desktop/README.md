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
