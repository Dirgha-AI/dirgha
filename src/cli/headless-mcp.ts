/**
 * MCP server resolution for headless entry points (`dirgha ask` / `dirgha run`).
 *
 * Uses the same configuration sources as the interactive CLI:
 *   1. persistent servers in `~/.dirgha/mcp.json` (`/mcp connect`)
 *   2. project `.mcp.json` / `.cursor/mcp.json` (walking up from cwd)
 *   3. `config.mcpServers` from `~/.dirgha/config.json` or project config
 *   4. opt-in Savvy MCP injection (default off)
 *
 * Clean mode never loads MCP servers, matching `main.ts`. Failures spawning
 * one server warn and continue; the headless permission engine still gates
 * every bridged tool call and writes its guard decision + receipt.
 */

import type { DirghaConfig } from "./config.js";
import type { Tool } from "../tools/registry.js";
import type { McpServerSpec } from "../mcp/loader.js";

export interface ResolvedMcpServers {
  specs: Record<string, McpServerSpec>;
  warnings: string[];
}

export async function resolveConfiguredMcpSpecs(opts: {
  cwd: string;
  config: DirghaConfig;
}): Promise<ResolvedMcpServers> {
  const warnings: string[] = [];
  const { isCleanMode } = await import("./clean-mode.js");
  if (isCleanMode()) return { specs: {}, warnings };

  const { loadMcpConfig, loadProjectMcpServers } = await import(
    "../mcp/mcp-config.js"
  );
  const persistedEntries = await loadMcpConfig();
  const persistedSpecs: Record<string, McpServerSpec> = {};
  for (const [name, entry] of Object.entries(persistedEntries)) {
    if (entry.type === "stdio" && entry.command) {
      persistedSpecs[name] = {
        command: entry.command,
        ...(entry.args !== undefined ? { args: entry.args } : {}),
        ...(entry.env !== undefined ? { env: entry.env } : {}),
        ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
      };
    } else if (entry.type === "http" && entry.url) {
      persistedSpecs[name] = {
        url: entry.url,
        ...(entry.bearerToken !== undefined
          ? { bearerToken: entry.bearerToken }
          : {}),
        ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
      };
    }
  }

  const projectEntries = await loadProjectMcpServers(opts.cwd);
  const projectSpecs: Record<string, McpServerSpec> = {};
  for (const [name, entry] of Object.entries(projectEntries)) {
    if (entry.type === "stdio" && entry.command) {
      projectSpecs[name] = {
        command: entry.command,
        ...(entry.args !== undefined ? { args: entry.args } : {}),
        ...(entry.env !== undefined ? { env: entry.env } : {}),
        ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
      };
    } else if (entry.type === "http" && entry.url) {
      projectSpecs[name] = {
        url: entry.url,
        ...(entry.bearerToken !== undefined
          ? { bearerToken: entry.bearerToken }
          : {}),
        ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
      };
    }
  }

  const merged: Record<string, McpServerSpec> = {
    ...persistedSpecs,
    ...projectSpecs,
    ...((opts.config.mcpServers ?? {}) as Record<string, McpServerSpec>),
  };

  // Opt-in Savvy MCP (default OFF): inject only when the user enabled it in
  // ~/.dirgha/config.json, no explicit `savvy` server exists, and the
  // executable is present. Missing binary warns but never crashes.
  const { applySavvyMcpInjection, readSavvyEnabled } = await import(
    "../mcp/savvy-mcp.js"
  );
  const savvyResult = applySavvyMcpInjection(merged, {
    enabled: readSavvyEnabled(),
  });
  if (savvyResult.warning) warnings.push(savvyResult.warning);
  return { specs: savvyResult.specs, warnings };
}

export interface LoadedHeadlessMcp {
  tools: Tool[];
  serverNames: string[];
  /** Usage instructions from each server's initialize reply, keyed by server name. */
  instructions: Record<string, string>;
  shutdown: () => Promise<void>;
}

export async function loadHeadlessMcpTools(opts: {
  cwd: string;
  config: DirghaConfig;
  onWarn?: (msg: string) => void;
}): Promise<LoadedHeadlessMcp> {
  const { specs, warnings } = await resolveConfiguredMcpSpecs(opts);
  for (const warning of warnings) opts.onWarn?.(warning);
  const serverNames = Object.keys(specs);
  if (serverNames.length === 0) {
    return { tools: [], serverNames: [], instructions: {}, shutdown: async () => {} };
  }
  const { loadMcpServers } = await import("../mcp/loader.js");
  const loaded = await loadMcpServers(specs, {
    onWarn: (msg) => opts.onWarn?.(msg),
  });
  return {
    tools: loaded.tools,
    serverNames,
    instructions: loaded.instructions,
    shutdown: loaded.shutdown,
  };
}
