# Agent feature polish: loops, notifications, tabs, plugins, MCP server

<!-- evidence: src/cli/__tests__/loop.test.ts src/cli/slash/__tests__/loop.test.ts src/cli/subcommands/__tests__/mcp.test.ts -->

This page covers the in-session agent features added in the CLI: scheduled
`/loop` prompts, desktop/terminal notifications, session tab state, the
declarative plugin manifest lifecycle, and MCP server mode over stdio.

## `/loop` — interval and cron schedules

`/loop` re-submits a prompt inside the current session on a fixed interval or
a five-field cron expression. Every loop is bounded.

```text
/loop 5m summarize the diff
/loop 0 9 * * 1-5 check the build --max 10
/loop list
/loop stop <id|all>
```

- Intervals accept `s`, `m`, `h` (`1s` minimum, `7d` maximum).
- Cron uses local wall-clock time: minute, hour, day-of-month, month,
  day-of-week (`0` or `7` = Sunday). Lists, ranges and `*/n` steps work.
- `--max N` bounds iterations (default 100, hard cap 1000). A loop is removed
  when it reaches its cap.
- If a loop fires while a turn is running, the prompt queues and runs when the
  current turn finishes.
- Loops are cleared on session exit.

The scheduler (`src/cli/loop.ts`) takes an injectable clock/timer, so tests
drive it with a fake clock and real timers never leak.

## Notifications

Add a `notifications` block to `~/.dirgha/config.json` (or project config):

```json
{
  "notifications": {
    "enabled": true,
    "desktop": false,
    "terminal": true,
    "events": ["task_complete", "approval_needed", "error"]
  }
}
```

- `enabled` defaults to whether stdout is a TTY; `terminal` defaults on and
  `desktop` is opt-in.
- Terminal notifications use an OSC 777 sequence and are skipped when stdout
  is not a TTY.
- Desktop notifications use `notify-send` on Linux (only with `DISPLAY` or
  `WAYLAND_DISPLAY`) and `osascript` on macOS; other platforms fall back to
  the terminal sink.
- Events fire on `agent_end` (task complete), pending approval prompts, and
  agent errors.
- Every title and body is sanitised before leaving the process: control
  characters are stripped, common credential shapes and secret-looking
  environment values are redacted, and text is truncated.

Sinks, spawning and the message boundary are injectable for tests.

## Session tabs

`src/tui/session-tabs.ts` is the TUI session tab state machine:

- `open(name, sessionId)` opens and focuses a tab, or focuses the existing tab
  when that session is already open. Duplicate names get ` (2)` suffixes.
- `switchTo(id | name | 1-based index)` changes focus.
- `close(target)` closes a tab and activates the right neighbour, else the
  left, else `null`.
- `rename(target, name)` keeps names unique; `renderSessionTabs()` produces a
  one-line strip (`1:main  2:review*`).
- Tabs round-trip through a versioned JSON snapshot. `saveSessionTabs` /
  `loadSessionTabs` persist to `~/.dirgha/session-tabs.json` atomically;
  malformed or duplicate entries are dropped on restore.

## Declarative plugin manifests

A plugin is a directory under `~/.dirgha/plugins/<name>/` (override with
`DIRGHA_PLUGINS_DIR`) containing `manifest.json` and `state.json`. A manifest
declares its name, semver version, optional description, tools, and
permissions:

```json
{
  "name": "team-tools",
  "version": "1.0.0",
  "description": "Custom tools for the team",
  "tools": [{ "name": "deploy", "description": "Deploy to staging" }],
  "permissions": ["fs:read", "shell"]
}
```

```bash
dirgha plugin install ./manifest.json
dirgha plugin list
dirgha plugin disable team-tools
dirgha plugin enable team-tools
dirgha plugin tools
dirgha plugin uninstall team-tools
```

Validation rejects unknown fields, invalid names/versions, duplicate or
malformed tools, and unknown or duplicate permissions before writing
anything. Known permissions are `fs:read`, `fs:write`, `shell`, `network`,
`notifications`, and `mcp`.

Permission gating fails closed: a plugin whose manifest asks for a permission
outside local policy installs disabled, `enable` throws `PluginPermissionError`,
and `authorize(plugin, permission)` only returns true for an enabled plugin
that declares the permission. Policy can be narrowed with
`DIRGHA_PLUGIN_ALLOW_PERMISSIONS=fs:read,notifications`.

## MCP server mode

`dirgha mcp serve` exposes the built-in Dirgha tool registry as an MCP server
over stdio using newline-delimited JSON-RPC 2.0. It supports `initialize`,
`ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read`,
plus a `dirgha://workspace` resource describing the working directory and
exposed tools. Alongside the built-in tools it serves eight workflow tools
(`dirgha_work_list`, `dirgha_work_show`, `dirgha_work_new`,
`dirgha_work_update`, `dirgha_work_comment`, `dirgha_work_decide`,
`dirgha_receipt_verify`, `dirgha_merge_check`) backed by the local work
provider, the workspace audit key and the read-only merge gate; see
[mcp-tools.md](mcp-tools.md#workflow-tools-on-dirgha-mcp-serve).

```bash
dirgha mcp serve
```

The server (`src/mcp/server.ts`) shares the transport interface and client
types in `src/mcp/`. Tool calls can be gated through `authorizeTool`; a thrown
tool error becomes an `isError: true` result while unknown methods get a
JSON-RPC `-32601`. `createLoopbackTransportPair()` lets the real client talk
to the server in-process without spawning a process.

## Verification

### Native work documents: specs, requirements, notes and decisions

Project documents live alongside work items in `.dirgha/work/`, but do not
rewrite work-item Markdown, the static repo wiki or any remote tracker. Use
`dirgha work doc create --kind spec|prd|note|decision`, with `--parent` for
nested pages and optional `--project` / `--item` links. `work doc list`, `show`,
`update` and `tree` provide human and JSON inspection and revisioned changes.

`work doc share <DOC-id> --out <bundle.json>` copies a complete subtree to a
non-overwriting, local `dirgha.work-documents.v1` JSON artifact. Another agent
can inspect that artifact, then run `work doc import <bundle.json>`. This is
file-based sharing only: Dirgha does not report a hosted link, remote sync or
permissions that it did not establish.

`work doc import <Markdown-file|directory> --agent <session-or-name>` ingests
authored content as inert Markdown, annotates source provenance, and preserves
folder nesting as note pages. `--stdin` requires `--title`; `--stdin --bundle`
imports JSON through a pipe instead. Directory symlinks and non-Markdown
files are not followed, and duplicate/bad bundles are refused atomically.
See [work-documents.md](work-documents.md) for options and provider boundaries.
Offline coverage lives in `src/work/__tests__/documents.test.ts` and
`src/cli/subcommands/__tests__/work-documents.test.ts`.

## CLI verification

```bash
npx vitest run \
  src/cli/__tests__/loop.test.ts \
  src/cli/slash/__tests__/loop.test.ts \
  src/extensions/__tests__/manifest.test.ts \
  src/mcp/__tests__/server-fixture.test.ts \
  src/tui/__tests__/notifications.test.ts \
  src/tui/__tests__/session-tabs.test.ts \
  src/cli/subcommands/__tests__/plugin.test.ts \
  src/cli/subcommands/__tests__/mcp.test.ts
npx tsc --noEmit -p tsconfig.json
```
