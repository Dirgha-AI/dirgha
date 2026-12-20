# Desktop LSP — process bridge adapters

The process side of the desktop language-server feature. The webview cannot
spawn processes, so the editor reaches LSP through a `ProcessAdapter`; the
native Tauri bridge (`desktop/src-tauri/src/lsp.rs`) is the production
implementation, tests inject an in-memory fake.

| Module | Responsibility |
|---|---|
| `processAdapter.ts` | `SpawnSpec` / `SpawnedProcess` / `ProcessAdapter` contract; fail-closed default (`unavailableLspProcessAdapter`) |
| `desktopProcessAdapter.ts` | The Tauri bridge over `lsp_spawn` / `lsp_write` / `lsp_kill` and the `deepcode://lsp-*` events |

## Invariants

- **argv-only, allowlisted.** The renderer names a `(command, args)` pair; the
  Rust side refuses anything outside its table (`LSP_SERVERS` in `lsp.rs`).
  Nothing is ever spawned through a shell. An `env` override from the renderer
  is refused — the host owns the server environment.
- **Fail closed.** No Tauri host means `unavailableLspProcessAdapter` and an
  explicit "LSP unavailable" reason, never a fabricated server.
- **The spawn is asynchronous.** A real process launch cannot return the child
  synchronously, so `spawn` / `write` / `kill` return promises. (This differs
  from an in-process Node host, where the child exists immediately.)
- **Confined cwd.** `cwd` is canonicalized and must be a directory (see
  `lsp.rs`); a relative or traversing path is refused.
- **Group-killed on close.** The child is in its own process group; closing the
  window (or app exit) reaps it and anything it spawned, plus stderr is bounded
  so a chatty server cannot flood the webview.

## Tests

```bash
cd desktop
npx vitest run src/features/lsp
npx tsc --noEmit -p tsconfig.json
```

## Never

- Never pass a renderer-supplied command that is not in the `LSP_SERVERS`
  allowlist through to `Command::new`.
- Never forward `env` from the renderer.
- Never let a stderr flood reach the webview unbounded.