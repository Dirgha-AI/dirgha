# MCP guides — Savvy and Arniko tool surfaces and client setup

<!-- evidence: src/mcp/__tests__/mcp-guides.test.ts -->

Dirgha exposes two Model Context Protocol (MCP) tool surfaces over stdio: the
native host (`dirgha-native-host --mcp`), which carries the Arniko scan tool,
and the standalone Savvy computer-use server (`savvy mcp`). Snippets below are
examples to copy and adjust; run `tools/list` against your installed build for
the live schemas.

## Arniko scan — `arniko_scan_sarif`

`dirgha-native-host --mcp` serves the 24 native tools listed in
[mcp-tools.md](mcp-tools.md), and every call passes through the safety gate
([GUARD.md](GUARD.md)). The Arniko scan tool (`crates/arniko-audit`) takes
either `findings` (raw scanner findings to normalize and deduplicate) or
`scan_path` (an existing directory inside the host workspace, checked as
`S0ReadOnly` by the gate before the scan; a path outside the workspace is
refused), plus an optional `package_purl`.

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"arniko_scan_sarif","arguments":{"scan_path":"src","package_purl":"pkg:npm/%40dirgha/code"}}}
```

`dirgha mcp serve` is a different surface (built-in coding tools plus workflow
tools such as `dirgha_work_list`); it does not serve `arniko_scan_sarif`.

## Savvy computer use — `savvy mcp`

Savvy (`pip install dirgha-savvy`) serves its computer-use tools over stdio as
`savvy mcp`. It is dry-run by default, and the gate and approval tickets live
in the server, so every client inherits them.

| Tool | Purpose |
|---|---|
| `savvy_observe` | Screen state summary (`scope`: screen, browser, phone, terminal). |
| `savvy_plan` | Plan commands for an intent. |
| `savvy_act` | Execute one command after gate approval; dry-run by default. |
| `savvy_decide` | Bounded judgment via the decider plug. |
| `savvy_stop` | Stop the current task. |
| `savvy_replay` | Replay a compiled workflow deterministically. |
| `savvy_approval` | Approval over MCP (`request`, `decide`, `status`, `events`); tickets are action-hash bound and single-use. |

Inside Dirgha Savvy is off by default: `dirgha savvy enable` writes
`savvy.enabled: true` to `~/.dirgha/config.json` and the MCP loader injects the
`savvy` stdio server (`savvy mcp`, 120 s request timeout) when the executable
is found (`SAVVY_BIN` or PATH). An explicit `savvy` entry in `~/.dirgha/mcp.json`
or `.mcp.json` is never overridden; `dirgha savvy disable` opts out.

## Client configuration

Each client below registers both servers: `savvy` and `arniko` (the native
host). OpenCode prefixes MCP tool names with the server name. A client-side
prompt is an extra layer and never replaces the server-side gate or ticket.

### opencode

Merge into `opencode.json` or `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "savvy": { "type": "local", "command": ["savvy", "mcp"], "timeout": 120000 },
    "arniko": { "type": "local", "command": ["dirgha-native-host", "--mcp"], "timeout": 120000 }
  },
  "permission": {
    "savvy_savvy_click": "ask",
    "savvy_savvy_type": "ask",
    "savvy_savvy_act": "ask"
  }
}
```

### Hermes

Merge into `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  savvy:
    command: savvy
    args: ["mcp"]
  arniko:
    command: dirgha-native-host
    args: ["--mcp"]
```

`hermes mcp test savvy` probes the server.

### Codex

Merge into `~/.codex/config.toml`:

```toml
[mcp_servers.savvy]
command = "savvy"
args = ["mcp"]

[mcp_servers.arniko]
command = "dirgha-native-host"
args = ["--mcp"]
```

`dirgha import config --from=codex` reads this file into Dirgha's MCP registry
(`~/.dirgha/mcp.json` with `--user`, `.mcp.json` otherwise); see
[import-config.md](import-config.md).
