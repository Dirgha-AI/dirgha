# desktop/src/features/lsp

Minimal LSP client for the desktop editor workbench (D5), plus the native
Tauri process bridge that backs the `ProcessAdapter` in production.

## Purpose

Go-to-definition (F12 / Cmd-click), references (Shift+F12), and document /
workspace symbol quick-pick (Ctrl/Cmd+Shift+O) for the file editor in the
Files panel. The client speaks JSON-RPC 2.0 over an injected transport; a
server manager resolves a language to an argv-only command and spawns it
through an injected `ProcessAdapter`. No server is ever auto-installed.

## Entry points

| File | Role |
|---|---|
| `protocol.ts` | LSP/JSON-RPC types, error classes, Content-Length framing, capability check |
| `locations.ts` | File URI helpers, result normalization (`Location`, `DocumentSymbol`, symbols) |
| `jsonRpc.ts` | Request ids, timeouts, `$/cancelRequest` cancellation, close handling |
| `client.ts` | `initialize` handshake, didOpen/didChange/didClose, definition/references/symbols |
| `registry.ts` | languageId mapping, default server commands, argv validation |
| `processAdapter.ts` | `ProcessAdapter` boundary, stdio transport adapter, fail-closed default |
| `desktopProcessAdapter.ts` | The Tauri bridge over `lsp_spawn` / `lsp_write` / `lsp_kill` and the `deepcode://lsp-*` events |
| `serverManager.ts` | spawn/initialize, capability state, bounded crash restart → `unavailable` |
| `workspace.ts` | keeps the active document synced on the current client |
| `useLspWorkbench.ts` | React hook: state + four navigation requests |
| `useLspNavigation.ts` | abortable navigation state, references panel, symbol picker, reveal target |
| `LspResultsPanel.tsx` | references overlay with keyboard navigation |
| `LspSymbolPicker.tsx` | document/workspace symbol quick pick |
| `editorNavigation.ts` | pure key/click → action mapping |

## Invariants

- Commands are argv arrays only; `shell: true` configs are rejected.
- Unconfigured language or missing workspace root → explicit
  `LSP unavailable: …` reason, never a fake empty result or auto-install.
- Crashes restart with bounded exponential backoff (`maxRestarts`, default 2)
  and end in the `unavailable` state; pending requests reject on close.
- Timeouts/aborts send `$/cancelRequest`; aborted requests reject with
  `LspCancelledError`.
- The production default `unavailableLspProcessAdapter` fails closed until a
  host process bridge is injected. Tests inject `FakeLspServer`.
- Empty/error/loading states are rendered honestly in both overlays.

## Native process bridge

The webview cannot spawn processes, so the editor reaches LSP through a
`ProcessAdapter`; the native Tauri bridge (`desktop/src-tauri/src/lsp.rs`,
reached through `desktopProcessAdapter.ts`) is the production implementation.

- **argv-only, allowlisted.** The renderer names a `(command, args)` pair; the
  Rust side refuses anything outside its table (`LSP_SERVERS` in `lsp.rs`).
  Nothing is ever spawned through a shell. An `env` override from the renderer
  is refused — the host owns the server environment.
- **Fail closed.** No Tauri host means `unavailableLspProcessAdapter` and an
  explicit "LSP unavailable" reason, never a fabricated server.
- **The spawn is asynchronous.** A real process launch cannot return the child
  synchronously, so `spawn` / `write` / `kill` return promises. The stdio
  transport (`createProcessTransport`) adapts that to the synchronous
  `LspTransport` the JSON-RPC client consumes.
- **Confined cwd.** `cwd` is canonicalized and must be a directory (see
  `lsp.rs`); a relative or traversing path is refused.
- **Group-killed on close.** The child is in its own process group; closing the
  window (or app exit) reaps it and anything it spawned, plus stderr is bounded
  so a chatty server cannot flood the webview.

## Test command

From `desktop/`:

```bash
npx vitest run src/features/lsp
```

`__tests__/fakeLspServer.ts` is the shared in-memory fake (framed JSON-RPC,
scripted handlers, delayed responses, crash/kill simulation).

## Never

- Never pass a renderer-supplied command that is not in the `LSP_SERVERS`
  allowlist through to `Command::new`.
- Never forward `env` from the renderer.
- Never let a stderr flood reach the webview unbounded.
