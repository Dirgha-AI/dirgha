# Desktop editor LSP client (D5)

<!-- evidence: desktop/src/features/lsp/__tests__/protocol.test.ts -->

Minimal, clean-room LSP client for the desktop code workbench. It covers
navigation only — go-to-definition, find-references and symbol quick-pick —
and is explicit about every unavailable or empty state.

## What works

- **F12** (or **Cmd/Ctrl + click**) jumps to the definition at the cursor.
  Results open the target file in the workbench and reveal/select the range.
- **Shift+F12** opens the references panel. Results show file, line/column and
  support ArrowUp/ArrowDown/Home/End/Enter/Escape; Enter jumps to the
  location.
- **Ctrl/Cmd+Shift+O** opens the symbol quick pick with two sources:
  **Document** symbols (from `textDocument/documentSymbol`) and **Workspace**
  symbols (from `workspace/symbol`, queried as you type). Arrow keys move,
  Enter jumps, Escape closes.
- Server manager spawns the configured language server (argv-only, no shell)
  through an injected `ProcessAdapter`, performs the `initialize` /
  `initialized` handshake, records advertised capabilities, sends
  `didOpen`/`didChange`/`didClose`, and handles timeouts and
  `$/cancelRequest` cancellation.
- Crashes restart with bounded exponential backoff (default 2 attempts:
  `backoffMs`, doubling up to `maxBackoffMs`). When the budget is exhausted
  the UI shows an explicit **LSP unavailable** reason. Unconfigured languages
  and missing workspace roots are refused immediately with no auto-install.

## Honest limitations (not mock-only — wired but host-dependent)

- The desktop webview cannot spawn processes directly. The production default
  is `unavailableLspProcessAdapter`, which fails closed with
  `LSP unavailable: No local process host is configured for language servers
  in this build.` A native process bridge must be injected as a
  `ProcessAdapter` to spawn real servers. Tests use the in-memory
  `FakeLspServer`.
- Default registry entries (TypeScript/JavaScript, Python, Rust, Go) are
  commands only; binaries are not bundled or installed. A missing executable
  surfaces as `LSP unavailable` from the spawn failure.
- Diagnostics/hover/completion and incremental sync are out of scope for this
  slice; changes are sent as full-text `didChange`.

## Modules

See `desktop/src/features/lsp/AGENTS.md` for the file map and invariants.

## Tests

From `desktop/`:

```bash
npx vitest run src/features/lsp
npx tsc --noEmit -p desktop/tsconfig.json   # from repo root
```
