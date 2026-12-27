# Import configuration from another coding agent

`dirgha import config` reads another coding agent's project (or user)
configuration and writes Dirgha's own files. It is **dry-run by default**:
the plan is printed and nothing is written until `--apply`. Sources are
opened read-only, no credential or auth file is ever read, and JSON output
carries metadata only — never MCP env values, headers or bearer tokens.

```bash
dirgha import config                       # dry run, all sources, project scope
dirgha import config --from=claude,codex   # narrow the sources
dirgha import config --apply               # write the planned files
dirgha import config --apply --force       # overwrite existing targets
dirgha import config --user --apply        # user-level skills/agents/commands/MCP → ~/.dirgha
dirgha import config --json                # machine-readable plan (metadata only)
```

Source keys are `claude`, `codex`, `cursor`, `gemini` and `windsurf` (or
`all`, the default). Each key maps to the configuration files that agent
writes on disk.

## What is read and where it lands

Project scope (default, under `--path`, default the current directory):

| Kind | Read from | Written to |
|---|---|---|
| Instructions | `CLAUDE.md`, `.claude/CLAUDE.md`, `AGENTS.md`, `.codex/AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `.windsurfrules`, `.windsurf/rules/*.md` | `DIRGHA.md` (one marked block) |
| MCP servers | `.cursor/mcp.json`, `.gemini/settings.json`, `.codex/config.toml` (`[mcp_servers]`) | `.mcp.json` (merged) |
| Skills | `.claude/skills/<name>/`, `.codex/skills/<name>/` | `.dirgha/skills/<name>/` |
| Subagents | `.claude/agents/*.md`, `.codex/agents/*.toml` | `.dirgha/agents/<name>.md` |
| Commands | `.claude/commands/*.md` | `.dirgha/commands/<name>.md` |

`.mcp.json` is already read natively by Dirgha (`loadProjectMcpServers`), so
it is the merge target and is never rewritten as a source; its existing
servers are preserved as they are.

User scope (`--user`, under `--home`, default `~`):

| Kind | Read from | Written to |
|---|---|---|
| MCP servers | `~/.claude.json` (`mcpServers`), `~/.cursor/mcp.json`, `~/.gemini/settings.json`, `~/.codex/config.toml`, `~/.codeium/windsurf/mcp_config.json` | `~/.dirgha/mcp.json` (merged) |
| Skills | `~/.claude/skills/`, `~/.codex/skills/` | `~/.dirgha/skills/` |
| Subagents | `~/.claude/agents/*.md`, `~/.codex/agents/*.toml` | `~/.dirgha/agents/` |
| Commands | `~/.claude/commands/*.md`, `~/.codex/prompts/*.md` | `~/.dirgha/commands/` |

User-level instruction files are not imported: Dirgha reads project-level
`DIRGHA.md` only, so copying them into `~/.dirgha` would create a file
nothing loads. The plan records that as a warning.

## Merge rules

- **`DIRGHA.md`** — imported instructions live inside
  `<!-- dirgha:import-config:start -->` … `<!-- dirgha:import-config:end -->`.
  Re-running replaces that block in place (idempotent). An existing
  `DIRGHA.md` without an in-order marker pair is left alone unless `--force`
  is passed, which appends the block; an end marker before a start marker is
  treated as no block rather than sliced. If the result would exceed 8,000
  bytes the plan warns, because Dirgha reads the first 8 KB of project
  memory. An existing `DIRGHA.md` larger than 1 MiB is skipped, never
  rewritten.
- **`.mcp.json` / `~/.dirgha/mcp.json`** — servers are normalised to Dirgha's
  entry shape (`type: "stdio"` with `command`/`args`/`env`, or `type: "http"`
  with `url` and `bearerToken` from `Authorization: Bearer …`). A server that
  already exists with identical settings is unchanged; one that differs is
  skipped unless `--force` is passed; settings are compared regardless of
  key order. A malformed existing file, a non-object file, or a non-object
  `mcpServers` is skipped, never overwritten; a valid file without
  `mcpServers` keeps its other keys and gains the merged object. An existing
  file larger than 1 MiB is skipped. Headers other than `Authorization` and
  SSE transports are reported as warnings because Dirgha's MCP client does
  not support them.
- **Skills** — the whole skill directory is copied (source symlinks skipped,
  capped at 100 files / 1 MiB). If any target file exists with different
  content the skill is skipped unless `--force` is passed. A symlink at a
  target file path is replaced with a regular file (temp file + rename),
  never written through; a target whose directory path contains a symlink
  (for example `.dirgha/skills` or `~/.dirgha` linked elsewhere) is skipped
  with a reason instead of writing through the link.
- **Subagents** — peer tool names are mapped to Dirgha tools
  (`Read`→`fs_read`, `Write`→`fs_write`, `Edit`/`MultiEdit`/`NotebookEdit`→
  `fs_edit`, `Bash`→`shell`, `Grep`→`search_grep`, `Glob`→`search_glob`,
  `LS`→`fs_ls`); unmapped tools are dropped with a warning. An agent with no
  `tools:` field, or `tools: "*"`, gets `tools: [*]` (the peer's "inherit
  all tools" meaning). An empty list or a list with only unmapped tools
  imports with no `tools:` line, which Dirgha parses as no tools
  (deny-by-default), so a restriction is never widened. When two sources
  define the same agent or command name, the first wins and the plan warns.
  `.codex/agents/*.toml` files become Markdown agents with
  `developer_instructions` as the prompt body. Peer model aliases are not
  mapped; the plan warns so a Dirgha model id can be set.
- **Commands** — `.claude/commands/*.md` and `.codex/prompts/*.md` become
  `.dirgha/commands/<name>.md`; `argument-hint: [file] [note]` becomes
  `arguments: [file, note]`.

Source files larger than 1 MiB are skipped with a warning naming the file
and its size, so a large user-level MCP config is never dropped silently.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Plan printed (dry run) or files written (`--apply`). |
| `2` | Usage error: unknown `--from` value or bad flag. |

`--dry-run` always wins over `--apply`.

<!-- evidence: src/import/__tests__/config.test.ts -->
<!-- evidence: src/cli/subcommands/__tests__/import-config.test.ts -->
