# MCP guides — Savvy and Arniko tool surfaces and client setup

<!-- evidence: src/mcp/__tests__/mcp-guides.test.ts -->

Dirgha exposes two Model Context Protocol (MCP) tool surfaces over stdio: the
native host (`dirgha-native-host --mcp`), which carries the Arniko scan tool
`arniko_scan_sarif`, and the standalone Savvy computer-use server
(`savvy mcp`). This page lists the tools on each surface and the client
configuration for three MCP hosts: opencode, Hermes and Codex.

All commands and snippets are examples to copy and adjust. Run `tools/list`
against your installed build for the live JSON schemas.

## 1. Arniko scan — `arniko_scan_sarif`

`dirgha-native-host --mcp` serves the 24 native tools listed in
[mcp-tools.md](mcp-tools.md), generated from the binary's own `tools/list`
reply. Every call passes through the safety gate. The Arniko scan tool is
`arniko_scan_sarif` (`crates/arniko-audit`).

| Input | Type | What it does |
|---|---|---|
| `findings` | array | Normalize and deduplicate raw scanner findings into SARIF-ready records. |
| `scan_path` | string | Run a budget-bounded scan of an existing directory inside the host workspace. The path is checked as `S0ReadOnly` by the gate before the scan; a path outside the workspace is refused. |
| `package_purl` | string (optional) | Package identity attached to the normalized findings. |

A scan call over stdio:

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"arniko_scan_sarif","arguments":{"scan_path":"src","package_purl":"pkg:npm/%40dirgha/code"}}}
```

`dirgha mcp serve` is a different surface: the built-in coding tools plus the
workflow tools (`dirgha_work_list`, `dirgha_merge_check` and the rest); it
does not serve `arniko_scan_sarif`.

## 2. Savvy computer use — `savvy mcp`

Savvy (`pip install dirgha-savvy`) serves its computer-use tools over stdio
when started as `savvy mcp`. The server is dry-run by default, and the policy
gate and approval tickets live inside the server, so every MCP client
inherits them.

| Tool | Purpose |
|---|---|
| `savvy_observe` | Latest screen state summary (`scope`: screen, browser, phone, terminal). |
| `savvy_plan` | Plan commands for an intent. |
| `savvy_act` | Execute one command after gate approval; dry-run by default. |
| `savvy_decide` | Bounded judgment via the decider plug. |
| `savvy_stop` | Stop the current task. |
| `savvy_replay` | Replay a compiled workflow deterministically. |
| `savvy_approval` | Approval over MCP: `request`, `decide`, `status`, `events`. Tickets are bound to the canonical action hash and are single-use. |

Inside Dirgha the Savvy server is off by default. `dirgha savvy enable` writes
`savvy.enabled: true` to `~/.dirgha/config.json`; on the next session the MCP
loader injects the `savvy` stdio server (`savvy mcp`, 120 s request timeout)
when the `savvy` executable is found (or `SAVVY_BIN` is set). An explicit
`savvy` entry in `~/.dirgha/mcp.json` or the project `.mcp.json` is never
overridden. `dirgha savvy disable` opts out and keeps Savvy from starting.

## 3. Client configuration

Each client below registers both servers: `savvy` for the computer-use
surface, and `arniko` for the native host, which carries `arniko_scan_sarif`.
OpenCode prefixes MCP tool names with the server name, so the Savvy tools
appear with the `savvy` prefix in front of their own names (`savvy_` twice),
and the scan tool appears with the `arniko` prefix in front of its name.

### opencode

Merge into `opencode.json` (project root) or `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "savvy": {
      "type": "local",
      "command": ["savvy", "mcp"],
      "timeout": 120000
    },
    "arniko": {
      "type": "local",
      "command": ["dirgha-native-host", "--mcp"],
      "timeout": 120000
    }
  },
  "permission": {
    "savvy_savvy_click": "ask",
    "savvy_savvy_type": "ask",
    "savvy_savvy_act": "ask",
    "arniko_arniko_scan_sarif": "allow"
  }
}
```

`opencode mcp list` reports each server as connected or names the reason it
did not start.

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

`hermes mcp test savvy` probes the server. Hermes' own approval prompt is an
extra host layer and does not replace the Savvy approval ticket.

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

`dirgha import config --from=codex` reads this file into Dirgha's MCP server
registry (`~/.dirgha/mcp.json` with `--user`, `.mcp.json` otherwise); see
[import-config.md](import-config.md).

## 4. Gate behaviour shared by every client

- Every native-host call passes through the safety gate before the tool runs
  ([GUARD.md](GUARD.md)).
- Savvy is dry-run until a live mode and an executor are chosen; a mutating
  `savvy_act` call needs `savvy_approval` to decide the ticket's exact
  `action_hash` before anything executes.
- A client-side prompt is an extra layer; it never bypasses the server-side
  gate or ticket.

## Verification

`src/mcp/__tests__/mcp-guides.test.ts` pins the tool names in this page to the
native-host tool table and the Savvy server, and parses each client block to
confirm it starts both stdio servers. Run it with
`npx vitest run src/mcp/__tests__/mcp-guides.test.ts`.
