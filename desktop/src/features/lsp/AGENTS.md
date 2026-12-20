# desktop/src/features/lsp

Minimal LSP client for the desktop editor workbench (D5).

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

## Test command

From `desktop/`:

```bash
npx vitest run src/features/lsp
```

`__tests__/fakeLspServer.ts` is the shared in-memory fake (framed JSON-RPC,
scripted handlers, delayed responses, crash/kill simulation).
