/**
 * `dirgha mcp` — two directions of the MCP bridge:
 *
 *   serve                        expose Dirgha's built-in tools as an MCP server
 *                                over stdio (a host spawns this and speaks
 *                                JSON-RPC 2.0 to it);
 *   add | list | auth | logout   manage MCP servers Dirgha is a client of;
 *   debug                        print what one server advertises.
 */

import { createRequire } from "node:module";
import {
  addMcpServer,
  loadMcpConfig,
  type McpServerEntry,
} from "../../mcp/mcp-config.js";
import {
  DefaultMcpClient,
  resolveMcpTimeouts,
  type McpPrompt,
} from "../../mcp/client.js";
import { HttpTransport, StdioTransport, type Transport } from "../../mcp/transport.js";
import {
  clearMcpOAuthToken,
  mcpOAuthStorePath,
  runPkceLogin,
  saveMcpOAuthToken,
} from "../../mcp/oauth.js";
import { randomUUID } from "node:crypto";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";
import { createToolRegistry, type ToolContext, type ToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { safeEnvironment } from "../../utils/env.js";
import {
  mcpToolsFromRegistry,
  serveStdioMcpServer,
  type McpServer,
  type McpServerResource,
  type StdioServerTransport,
} from "../../mcp/server.js";
import {
  createWorkflowMcpTools,
  type WorkflowMcpToolOptions,
} from "../../mcp/workflow-tools.js";

function usage(): string {
  return [
    "usage: dirgha mcp <command>",
    "",
    "  serve                              Serve Dirgha's built-in tools over MCP stdio",
    "  add <name> --url <url>             Add a remote (http) MCP server",
    "  add <name> -- <command> [args...]  Add a local (stdio) MCP server",
    "  list [--json] [--no-connect]       List saved servers and their connected state",
    "  auth <name>                        OAuth (PKCE) login for a remote server",
    "  logout <name>                      Drop the stored OAuth token for a server",
    "  debug <name> [--json]              Print protocol, tools, resources and prompts",
    "",
    "usage: dirgha mcp serve",
    "  Serve Dirgha's built-in tools over MCP stdio (JSON-RPC 2.0).",
    "  A host spawns this command; nothing is printed to stdout except MCP frames.",
    "",
    "Options:",
    "  -h, --help    Show this help (no value: --help=true is rejected)",
  ].join("\n");
}

/**
 * `mcp serve` takes no options beyond help. Report anything flag-shaped
 * instead of ignoring it, so a misspelled option never silently reaches the
 * MCP loop.
 */
export function mcpServeOptionError(args: readonly string[]): string | null {
  let literal = false;
  for (const arg of args) {
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (literal) continue;
    if (arg === "--help" || arg === "-h") continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      return eq > 0
        ? `flag_takes_no_value: --${name} does not take a value`
        : `unknown_option: --${name}`;
    }
    if (arg.startsWith("-") && arg.length > 1) return `unknown_option: ${arg}`;
    return `unexpected argument: ${arg}`;
  }
  return null;
}

export interface ServeDirghaMcpOptions {
  cwd?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Override the tool registry (tests). Defaults to builtInTools. */
  registry?: ToolRegistry;
  /** Override the execution context (tests). */
  toolContext?: Partial<ToolContext>;
  /** Override the advertised resources (tests). */
  resources?: McpServerResource[];
  /** Override the workflow-tool options (tests). */
  workflowToolOptions?: WorkflowMcpToolOptions;
}

export interface DirghaMcpHandle {
  server: McpServer;
  transport: StdioServerTransport;
  close: () => Promise<void>;
}

/** Build the MCP server over stdio for the local tool registry. */
export function serveDirghaMcp(
  opts: ServeDirghaMcpOptions = {},
): DirghaMcpHandle {
  const cwd = opts.cwd ?? process.cwd();
  const registry = opts.registry ?? createToolRegistry(builtInTools);
  const controller = new AbortController();
  const ctx: ToolContext = {
    cwd,
    env: safeEnvironment(),
    sessionId: randomUUID(),
    signal: controller.signal,
    sandbox: null,
    sandboxMode: "off",
    ...opts.toolContext,
  };
  const pkgVersion: string = (() => {
    try {
      const req = createRequire(import.meta.url);
      return (req("../../../package.json") as { version?: string }).version ?? "0.0.0-dev";
    } catch {
      return "0.0.0-dev";
    }
  })();
  const tools = [
    ...mcpToolsFromRegistry(registry, ctx),
    ...createWorkflowMcpTools({ cwd, ...opts.workflowToolOptions }),
  ];
  const resources: McpServerResource[] = opts.resources ?? [
    {
      uri: "dirgha://workspace",
      name: "Workspace",
      description: "Current working directory and exposed tool names",
      mimeType: "application/json",
      read: () => [
        {
          uri: "dirgha://workspace",
          mimeType: "application/json",
          text: JSON.stringify({
            cwd,
            sessionId: ctx.sessionId,
            tools: tools.map((tool) => tool.name),
          }),
        },
      ],
    },
  ];
  const handle = serveStdioMcpServer({
    serverInfo: { name: "dirgha", version: pkgVersion },
    tools,
    resources,
    ...(opts.input ? { input: opts.input } : {}),
    ...(opts.output ? { output: opts.output } : {}),
  });
  return {
    ...handle,
    close: async () => {
      controller.abort();
      await handle.close();
    },
  };
}


/** Parsed `dirgha mcp add` arguments. */
export interface McpAddArgs {
  name: string;
  entry: McpServerEntry;
}

/** Parse `add <name> --url <url>` or `add <name> -- <command> [args...]`. */
export function parseMcpAddArgs(argv: readonly string[]): McpAddArgs | { error: string } {
  const name = argv[0];
  if (!name || name.startsWith("-")) return { error: "usage: dirgha mcp add <name> (--url <url> | -- <command> [args...])" };
  if (argv.includes("--url")) {
    const idx = argv.indexOf("--url");
    const url = argv[idx + 1];
    if (!url || url.startsWith("-")) return { error: "--url needs a URL" };
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { error: `unsupported url scheme "${parsed.protocol}"` };
      }
    } catch {
      return { error: `not a valid URL: ${url}` };
    }
    return { name, entry: { type: "http", url } };
  }
  const sep = argv.indexOf("--");
  const command = sep >= 0 ? argv[sep + 1] : undefined;
  if (!command) {
    return { error: "usage: dirgha mcp add <name> -- <command> [args...] (or --url <url>)" };
  }
  const rest = argv.slice(sep + 2);
  return { name, entry: { type: "stdio", command, ...(rest.length > 0 ? { args: rest } : {}) } };
}

/** Build a transport + client for one configured server entry. */
export function createClientForEntry(
  entry: McpServerEntry,
  opts: { bearerProvider?: () => Promise<string | undefined> } = {},
): { client: DefaultMcpClient; transport: Transport } {
  const timeouts = resolveMcpTimeouts({
    timeoutMs: entry.timeoutMs,
    ...(entry.timeout ? { timeout: entry.timeout } : {}),
  });
  if (entry.type === "http" && entry.url) {
    const transport = new HttpTransport({
      url: entry.url,
      ...(entry.bearerToken !== undefined ? { bearerToken: entry.bearerToken } : {}),
      ...(opts.bearerProvider ? { bearerProvider: opts.bearerProvider } : {}),
    });
    return { client: new DefaultMcpClient(transport, { timeouts }), transport };
  }
  const transport = new StdioTransport({
    command: entry.command ?? "",
    ...(entry.args !== undefined ? { args: entry.args } : {}),
    ...(entry.env !== undefined ? { env: entry.env } : {}),
  });
  return { client: new DefaultMcpClient(transport, { timeouts }), transport };
}

export interface McpServerProbe {
  name: string;
  type: string;
  connected: boolean;
  tools?: number;
  error?: string;
  hasOAuthToken?: boolean;
}

/** Connect to one saved server, list its tools and disconnect (list verb). */
export async function probeMcpServer(
  name: string,
  entry: McpServerEntry,
  opts: { startupTimeoutMs?: number } = {},
): Promise<McpServerProbe> {
  const { oauthBearerProvider, readMcpOAuthStore } = await import("../../mcp/oauth.js");
  const tokens = await readMcpOAuthStore();
  const hasOAuthToken = Boolean(tokens[name]);
  const { client } = createClientForEntry(entry, { bearerProvider: oauthBearerProvider(name) });
  try {
    await Promise.race([
      (async () => {
        await client.initialize();
        await client.listTools();
      })(),
      new Promise<void>((_, reject) =>
        setTimeout(
          () => reject(new Error(`connect timed out after ${opts.startupTimeoutMs ?? 3000}ms`)),
          opts.startupTimeoutMs ?? 3000,
        ).unref(),
      ),
    ]);
    const tools = await client.listTools();
    await client.close().catch(() => {});
    return { name, type: entry.type, connected: true, tools: tools.length, hasOAuthToken };
  } catch (err) {
    await client.close().catch(() => {});
    return {
      name,
      type: entry.type,
      connected: false,
      error: err instanceof Error ? err.message : String(err),
      hasOAuthToken,
    };
  }
}

/** Format `dirgha mcp list` rows. */
export function formatMcpProbeList(probes: readonly McpServerProbe[]): string {
  if (probes.length === 0) return "No MCP servers saved in ~/.dirgha/mcp.json.";
  return probes
    .map((p) => {
      const auth = p.hasOAuthToken ? "  oauth=yes" : "";
      if (p.connected) return `  ${p.name}  [${p.type}]  connected (${p.tools ?? 0} tools)${auth}`;
      return `  ${p.name}  [${p.type}]  error: ${p.error ?? "unknown"}${auth}`;
    })
    .join("\n");
}

export interface McpDebugReport {
  name: string;
  protocolVersion?: string;
  serverInfo?: { name: string; version: string };
  capabilities?: Record<string, unknown>;
  instructions?: string;
  tools: string[];
  resources: string[];
  prompts: McpPrompt[];
}

/** Format `dirgha mcp debug <name>` output. Nothing secret is printed. */
export function formatMcpDebugReport(report: McpDebugReport): string {
  const lines = [
    `server: ${report.name}`,
    `protocol: ${report.protocolVersion ?? "(none)"}`,
    `serverInfo: ${report.serverInfo ? `${report.serverInfo.name} ${report.serverInfo.version}` : "(none)"}`,
    `capabilities: ${Object.keys(report.capabilities ?? {}).join(", ") || "(none)"}`,
    `tools (${report.tools.length}): ${report.tools.join(", ") || "-"}`,
    `resources (${report.resources.length}): ${report.resources.join(", ") || "-"}`,
    `prompts (${report.prompts.length}): ${report.prompts.map((p) => p.name).join(", ") || "-"}`,
  ];
  if (report.instructions) lines.push(`instructions: ${report.instructions}`);
  return lines.join("\n");
}

/** Connect, collect everything the server advertises, disconnect. */
export async function debugMcpServer(name: string, entry: McpServerEntry): Promise<McpDebugReport> {
  const { oauthBearerProvider } = await import("../../mcp/oauth.js");
  const { client } = createClientForEntry(entry, { bearerProvider: oauthBearerProvider(name) });
  try {
    const init = await client.initialize();
    const tools = await client.listTools().catch(() => []);
    const resources = await client.listResources().catch(() => []);
    const prompts = await client.listPrompts().catch(() => []);
    return {
      name,
      protocolVersion: client.negotiatedProtocolVersion ?? init.protocolVersion,
      serverInfo: init.serverInfo,
      capabilities: init.capabilities,
      ...(client.serverInstructions ? { instructions: client.serverInstructions } : {}),
      tools: tools.map((t) => t.name),
      resources: resources.map((r) => r.uri),
      prompts,
    };
  } finally {
    await client.close().catch(() => {});
  }
}

export const mcpSubcommand: Subcommand = {
  name: "mcp",
  description: "Expose Dirgha tools as an MCP server over stdio, or inspect MCP",
  async run(argv, ctx): Promise<number> {
    if (argv.length === 0) {
      stderr.write(`${usage()}\n`);
      return 1;
    }
    // Only a bare --help/-h is help; --help=true is a boolean given a value.
    if (argv[0] === "help" || argv.some((arg) => arg === "--help" || arg === "-h")) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    const op = argv[0];
    const rest = argv.slice(1);
    if (op === "serve") {
      const optionError = mcpServeOptionError(rest);
      if (optionError) {
        stderr.write(`dirgha mcp serve: ${optionError}\n${usage()}\n`);
        return 2;
      }
      const handle = serveDirghaMcp({ cwd: ctx.cwd });
      await new Promise<void>((resolve) => {
        handle.transport.onClose(() => resolve());
      });
      await handle.close();
      return 0;
    }
    if (op === "add") {
      const parsed = parseMcpAddArgs(rest);
      if ("error" in parsed) {
        stderr.write(`dirgha mcp add: ${parsed.error}\n`);
        return 2;
      }
      await addMcpServer(parsed.name, parsed.entry);
      const target = parsed.entry.type === "http" ? parsed.entry.url : [parsed.entry.command, ...(parsed.entry.args ?? [])].join(" ");
      stdout.write(`Added MCP server "${parsed.name}" [${parsed.entry.type}] ${target}\n`);
      return 0;
    }
    if (op === "list") {
      if (rest.includes("--help") || rest.includes("-h")) {
        stdout.write(`${usage()}\n`);
        return 0;
      }
      const asJson = rest.includes("--json");
      const connect = !rest.includes("--no-connect");
      const saved = await loadMcpConfig();
      const entries = Object.entries(saved);
      if (entries.length === 0) {
        stdout.write(asJson ? "[]\n" : "No MCP servers saved in ~/.dirgha/mcp.json.\n");
        return 0;
      }
      if (!connect) {
        for (const [name, entry] of entries) {
          const target = entry.type === "http" ? entry.url : entry.command;
          stdout.write(`  ${name}  [${entry.type}]  ${target ?? ""}\n`);
        }
        return 0;
      }
      const probes = await Promise.all(entries.map(([name, entry]) => probeMcpServer(name, entry)));
      stdout.write(asJson ? `${JSON.stringify(probes, null, 2)}\n` : `${formatMcpProbeList(probes)}\n`);
      return 0;
    }
    if (op === "auth") {
      const name = rest[0];
      if (!name || name.startsWith("-")) {
        stderr.write("usage: dirgha mcp auth <name>\n");
        return 2;
      }
      const saved = await loadMcpConfig();
      const entry = saved[name];
      if (!entry || entry.type !== "http" || !entry.url) {
        stderr.write(`dirgha mcp auth: no remote (http) MCP server named "${name}"\n`);
        return 1;
      }
      try {
        const token = await runPkceLogin({ serverUrl: entry.url, clientName: "dirgha-cli" });
        await saveMcpOAuthToken(name, token);
        stdout.write(`Authorized "${name}". Token stored in ${mcpOAuthStorePath()} (mode 0600).\n`);
        return 0;
      } catch (err) {
        stderr.write(`dirgha mcp auth: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    if (op === "logout") {
      const name = rest[0];
      if (!name || name.startsWith("-")) {
        stderr.write("usage: dirgha mcp logout <name>\n");
        return 2;
      }
      const dropped = await clearMcpOAuthToken(name);
      stdout.write(
        dropped
          ? `Dropped the OAuth token for "${name}".\n`
          : `No OAuth token stored for "${name}".\n`,
      );
      return 0;
    }
    if (op === "debug") {
      const name = rest[0];
      if (!name || name.startsWith("-")) {
        stderr.write("usage: dirgha mcp debug <name>\n");
        return 2;
      }
      const saved = await loadMcpConfig();
      const entry = saved[name];
      if (!entry) {
        stderr.write(`dirgha mcp debug: no MCP server named "${name}"\n`);
        return 1;
      }
      try {
        const report = await debugMcpServer(name, entry);
        stdout.write(`${rest.includes("--json") ? JSON.stringify(report, null, 2) : formatMcpDebugReport(report)}\n`);
        return 0;
      } catch (err) {
        stderr.write(`dirgha mcp debug: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    stderr.write(`Unknown mcp command "${op}".\n${usage()}\n`);
    return 1;
  },
};
