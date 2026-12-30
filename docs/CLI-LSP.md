# Opt-in Language Server Integration

<!-- evidence: src/cli/subcommands/__tests__/lsp.test.ts -->

Dirgha can query language servers for diagnostics, symbol navigation and code
actions. The feature is **off by default**: no server process is spawned until
you opt in.

## Enabling

Opt in with the CLI flag for a single run:

```bash
dirgha --lsp "fix the type error in src/index.ts"
```

Or persist the preference:

```bash
dirgha lsp enable    # writes lsp.enabled = true to ~/.dirgha/config.json
dirgha lsp disable
```

Config (`~/.dirgha/config.json` or trusted `.dirgha/config.json`):

```json
{
  "lsp": {
    "enabled": true,
    "requestTimeoutMs": 2000,
    "startupTimeoutMs": 750,
    "diagnosticsTimeoutMs": 1000,
    "maxRestarts": 2,
    "maxDiagnostics": 50,
    "maxContextChars": 4000,
    "maxFiles": 8,
    "servers": {
      "typescript": {
        "command": "typescript-language-server",
        "args": ["--stdio"]
      },
      "python": {
        "command": "pyright-langserver",
        "args": ["--stdio"]
      }
    }
  }
}
```

Environment override: `DIRGHA_LSP=1` enables, `DIRGHA_LSP=0` disables.

Built-in server defaults:

| Server id | Extensions | Default command |
|---|---|---|
| `typescript` | `.ts .tsx .js .jsx .mjs .cjs .mts .cts` | `typescript-language-server --stdio` |
| `python` | `.py .pyi` | `pyright-langserver --stdio` |

Override any field (`command`, `args`, `env`, `extensions`, `languageId`,
`languageIds`, `rootMarkers`) per server id, add a custom server entry, or set
`"enabled": false` on a server to turn just that one off. Servers are launched
with a sanitised environment; server stderr is captured into a bounded tail and
never forwarded to the terminal.

## Lifecycle

The manager keeps one client per `(server id, workspace root)`:

1. `initialize` / `initialized` handshake with bounded startup timeout
   (default 750 ms) and capability capture.
2. `textDocument/didOpen` on first file access and
   `textDocument/didChange` (full-text sync) when a document is updated.
3. `textDocument/publishDiagnostics` notifications are cached per file.
4. `shutdown` + `exit` on teardown, bounded by `shutdownTimeoutMs`.

Failure handling:

- **Missing server binary** is detected immediately (no spawn) and returns an
  honest unavailable result. The path degrades in well under 1 second with a
  single notice, never repeated error output.
- **Hung requests / initialize** time out at `requestTimeoutMs` /
  `startupTimeoutMs`.
- **Crashes** trigger a restart up to `maxRestarts` (default 2, i.e. initial
  launch plus two restarts). After the cap the server is marked unavailable
  with one notice.

## Diagnostics in agent context

When enabled, workspace diagnostics are collected into the system prompt inside
an `<lsp_diagnostics>` section (bounded by `maxFiles`, `maxDiagnostics` and
`maxContextChars`). Each line uses the compact format:

```
path/to/file.ts:12:error:cannot assign string to number
path/to/file.py:4:warning:unused variable
```

Line numbers are 1-based. Severities map to `error` (1), `warning` (2),
`info` (3) and `hint` (4). Duplicate entries are removed, entries are sorted by
file/line/severity, and output is truncated with an explicit
`[... N more diagnostic(s) omitted]` marker when over budget.

## Tools

The agent exposes read-only LSP tools (they degrade honestly when disabled or
when a server is unavailable):

| Tool | Purpose |
|---|---|
| `lsp_diagnostics` | Diagnostics for `filePath` / `filePaths` (or workspace scan) |
| `go_to_definition` | Definition location at 1-indexed line/character |
| `find_references` | Reference locations at 1-indexed line/character |
| `hover_documentation` | Hover text/markdown |
| `document_symbols` | Symbol outline for a file |
| `code_actions` | Quick fixes / refactors for a range |

## Commands

```bash
dirgha lsp status [--json]
dirgha lsp diagnostics [file...] [--json]
dirgha lsp definition <file> <line> <character> [--json]
dirgha lsp references <file> <line> <character> [--json]
dirgha lsp code-actions <file> <line> <character> [endLine endCharacter] [--json]
dirgha lsp enable | disable
```

`--json` (or piped stdout for `status`) emits the standard
`{"ok":true,"data":...}` envelope.

## Tests

Targeted coverage lives in `src/lsp/__tests__/` and uses an in-repo Node
fixture (`src/lsp/__tests__/fixtures/fake-lsp-server.mjs`) that speaks
Content-Length framed JSON-RPC over stdio. The suite covers TypeScript and
Python diagnostics, definition/references/code actions, `didChange`, request
and initialize timeouts, crash restart + cap, missing-server degradation under
one second with one notice, and bounded/deduped context formatting.
