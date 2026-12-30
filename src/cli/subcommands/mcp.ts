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
import { readFile } from "node:fs/promises";
import { emitJson, fail, ok } from "../json.js";
import { loadConfig } from "../config.js";
import { resolveConfiguredMcpSpecs } from "../headless-mcp.js";
import type { McpServerSpec } from "../../mcp/loader.js";
import {
  createMcpClient,
  MCP_DISCOVERY_MAX_BYTES,
  type McpClient,
} from "../../mcp/client.js";
import {
  discoverConfiguredMcp,
  inspectMcpClient,
  type DiscoverySelection,
  type McpInspection,
} from "../../mcp/discovery.js";
import { serverAllows } from "../../mcp/discovery-config.js";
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
    "  discover [server] [tools|resources|prompts|templates] [--json] [--mcp-config path]",
    "  read <server> <uri> [--json] [--mcp-config path]",
    "  prompt <server> <prompt-name> [--json] [--mcp-config path]",
    "  serve-review                       Serve the read-only PR review tools over MCP stdio",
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

interface DiscoveryFlags {
  positionals: string[];
  configPath?: string;
  timeoutMs?: number;
  strict: boolean;
}

function parseDiscoveryFlags(argv: string[]): DiscoveryFlags {
  const parsed: DiscoveryFlags = { positionals: [], strict: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--json") continue;
    if (flag === "--strict-config" || flag === "--strict-mcp-config") {
      parsed.strict = true;
      continue;
    }
    if (flag === "--timeout-ms") {
      const raw = argv[++index];
      if (!raw || !/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2_147_483_647
        || parsed.timeoutMs !== undefined) {
        throw new Error("--timeout-ms requires one integer in 1..2147483647");
      }
      parsed.timeoutMs = Number(raw);
      continue;
    }
    if (flag === "--mcp-config") {
      const path = argv[++index];
      if (!path || path.startsWith("--") || parsed.configPath !== undefined) {
        throw new Error("--mcp-config requires one non-empty path");
      }
      parsed.configPath = path;
      continue;
    }
    if (flag.startsWith("-")) throw new Error(`Unknown MCP discovery flag: ${flag}`);
    parsed.positionals.push(flag);
  }
  if (parsed.strict && parsed.configPath === undefined) {
    throw new Error("--strict-mcp-config requires --mcp-config <path>");
  }
  return parsed;
}

async function explicitMcpSpecs(path: string): Promise<Record<string, McpServerSpec>> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("MCP config must be a JSON object");
  }
  const raw = (parsed as { mcpServers?: unknown }).mcpServers;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("MCP config must contain an mcpServers object");
  }
  const specs: Record<string, McpServerSpec> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`MCP server ${name} must be an object`);
    }
    const spec = value as Record<string, unknown>;
    const hasCommand = Object.prototype.hasOwnProperty.call(spec, "command");
    const hasUrl = Object.prototype.hasOwnProperty.call(spec, "url");
    const command = hasCommand && typeof spec.command === "string" && spec.command.length > 0;
    const url = hasUrl && typeof spec.url === "string" && spec.url.length > 0;
    if (hasCommand === hasUrl || command === url) {
      throw new Error(`MCP server ${name} requires exactly one non-empty command or url`);
    }
    // Keep the discriminated transport shape even when JSON contains an
    // opposite empty or invalid field. Never let later "url" in spec checks
    // select a different transport from the validated command.
    const { command: explicitCommand, url: explicitUrl, ...options } = spec;
    specs[name] = (command
      ? { ...options, command: explicitCommand as string }
      : { ...options, url: explicitUrl as string }) as McpServerSpec;
  }
  return specs;
}

/** Resolve the same persisted/project/config registry as headless MCP loading. */
async function discoveryRegistry(cwd: string, path?: string, strict = false): Promise<{
  specs: Record<string, McpServerSpec>;
  sources: Record<string, string>;
  warnings: string[];
}> {
  if (path !== undefined) {
    const specs = await explicitMcpSpecs(path);
    const explicitSources = Object.fromEntries(Object.keys(specs).map((name) => [name, "--mcp-config"]));
    if (!strict) {
      const ambient = await discoveryRegistry(cwd);
      return {
        specs: { ...ambient.specs, ...specs },
        sources: { ...ambient.sources, ...explicitSources },
        warnings: ambient.warnings,
      };
    }
    return { specs, sources: explicitSources, warnings: [] };
  }
  const config = await loadConfig(cwd);
  const resolved = await resolveConfiguredMcpSpecs({ cwd, config });
  const { loadMcpConfig, loadProjectMcpServers } = await import("../../mcp/mcp-config.js");
  const persisted = await loadMcpConfig();
  const project = await loadProjectMcpServers(cwd);
  const sources: Record<string, string> = {};
  for (const name of Object.keys(resolved.specs)) {
    sources[name] = name in (config.mcpServers ?? {})
      ? "config"
      : name in project ? "project" : name in persisted ? "persisted" : "configured";
  }
  return { ...resolved, sources };
}

/**
 * The base loader only returns bridged tools. Use its exact transport/client
 * stack to expose prompts and resources on that same connection, and explicitly
 * own cleanup here (including a failed initialize) rather than leaking a child.
 */
async function inspectMcpServer<T>(
  spec: McpServerSpec,
  inspect: (client: McpClient, initialized: Awaited<ReturnType<McpClient["initialize"]>>) => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const client: McpClient = createMcpClient(spec, {
    discovery: true,
    ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
  });
  try {
    const initialized = await client.initialize();
    return await inspect(client, initialized);
  } finally {
    await client.close();
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length <= 512 ? message : `${message.slice(0, 509)}...`;
}

/** Write an already-bounded payload, refusing success with a nonzero failure if data does not fit. */
function emitDiscoveryJson(payload: unknown): boolean {
  const encoded = JSON.stringify(payload);
  if (Buffer.byteLength(encoded, "utf8") > MCP_DISCOVERY_MAX_BYTES) {
    const error = {
      ok: false,
      error: {
        code: "DISCOVERY_OUTPUT_LIMIT",
        message: `Discovery output exceeds its ${MCP_DISCOVERY_MAX_BYTES}-byte JSON envelope limit`,
      },
    };
    emitJson(error);
    return false;
  }
  emitJson(payload);
  return true;
}

async function runMcpDiscovery(
  operation: "list" | "read" | "prompt" | "discover",
  argv: string[],
  cwd: string,
): Promise<number> {
  try {
    const flags = parseDiscoveryFlags(argv);
    const [first, second] = flags.positionals;
    let server: string | undefined = first;
    let selection: string | undefined = second;
    const extra = flags.positionals[2];
    if (operation === "discover" && selection === undefined
      && ["tools", "resources", "prompts", "templates"].includes(server ?? "")) {
      selection = server;
      server = undefined;
    }
    if ((operation === "read" || operation === "prompt") && (!server || !selection || extra !== undefined)) {
      throw new Error(`Usage: mcp ${operation} <server> ${operation === "prompt" ? "<prompt-name>" : "<uri>"} [--json] [--mcp-config <path>]`);
    }
    if (operation === "list" && extra !== undefined) {
      throw new Error("Usage: mcp list [server] [tools|resources|prompts|templates] [--json] [--mcp-config <path>]");
    }
    if (operation === "discover" && extra !== undefined) {
      throw new Error("Usage: mcp discover [server] [tools|resources|prompts|templates] [--json] [--mcp-config <path>]");
    }
    if ((operation === "list" || operation === "discover") && selection !== undefined
      && !["tools", "resources", "prompts", "templates"].includes(selection)) {
      throw new Error(`Unknown MCP discovery kind: ${selection}`);
    }
    const registry = await discoveryRegistry(cwd, flags.configPath, flags.strict);
    if (operation === "discover") {
      if (server !== undefined && registry.specs[server] === undefined) {
        emitDiscoveryJson(fail("NOT_FOUND", `MCP server not found: ${server}`, "Run dirgha mcp list to inspect configured servers."));
        return 1;
      }
      if (server && !serverAllows({ ...registry.specs[server]!, name: server })) {
        emitDiscoveryJson(fail("FORBIDDEN", `MCP server ${server} is disabled`, "disabled"));
        return 1;
      }
      const selectedNames = server ? [server] : Object.keys(registry.specs).sort();
      const summary = await discoverConfiguredMcp(
        Object.fromEntries(selectedNames.map((name) => [name, registry.specs[name]!])),
        Object.fromEntries(selectedNames.map((name) => [name, registry.sources[name]!])),
        {
          ...(server ? { server } : {}), candidateLimit: 64,
          ...(flags.timeoutMs !== undefined ? { discoverTimeoutMs: flags.timeoutMs } : {}),
          tools: selection === undefined || selection === "tools",
          resources: selection === undefined || selection === "resources",
          prompts: selection === undefined || selection === "prompts",
          resourceTemplates: selection === undefined || selection === "templates",
        },
      );
      const failures = summary.failures.length > 0 || summary.inspections.some((inspection) => inspection.status !== "inspected");
      if (failures) {
        void emitDiscoveryJson({ ...fail("INTERNAL", "One or more configured MCP servers could not be completely inspected"), data: summary });
        return 1;
      }
      return emitDiscoveryJson(ok(summary)) ? 0 : 1;
    }
    if (server === undefined) {
      if (emitDiscoveryJson(ok({
        servers: Object.keys(registry.specs).sort().map((name) => ({
          name,
          configured: true,
          source: registry.sources[name]!,
        })),
      }))) return 0;
      return 1;
    }
    const spec = registry.specs[server];
    if (spec === undefined) {
      emitDiscoveryJson(fail("NOT_FOUND", `MCP server not found: ${server}`, "Run dirgha mcp list to inspect configured servers."));
      return 1;
    }
    if (!serverAllows({ ...spec, name: server })) {
      emitDiscoveryJson(fail("FORBIDDEN", `MCP server ${server} is disabled`, "disabled"));
      return 1;
    }
    if (operation === "prompt") {
      const result = await inspectMcpServer(spec, (client) => client.getPrompt(selection!), flags.timeoutMs);
      return emitDiscoveryJson(ok({ server, configured: true, prompt: selection, result })) ? 0 : 1;
    }
    if (operation === "read") {
      const contents = await inspectMcpServer(spec, (client) => client.readResource(selection!), flags.timeoutMs);
      if (!emitDiscoveryJson(ok({ server, configured: true, uri: selection, contents }))) return 1;
      return 0;
    }
    const data: Record<string, unknown> = {
      mode: "inspection",
      status: "inspected",
      server,
      configured: true,
      source: registry.sources[server],
      failures: [] as Array<{ kind: string; code: string; error: string }>,
    };
    const failures = data.failures as Array<{ kind: string; code: string; error: string }>;
    await inspectMcpServer(spec, async (client, initialized) => {
      const selectedKinds = selection ? [selection as DiscoverySelection] : ["tools", "resources", "prompts", "templates"] as DiscoverySelection[];
      const inspected: McpInspection = await inspectMcpClient(server, client, initialized, selectedKinds);
      data.serverInfo = initialized.serverInfo;
      data.serverCapabilities = inspected.serverCapabilities;
      data.clientCapabilities = inspected.clientCapabilities;
      for (const kind of selectedKinds) {
        const key = kind === "templates" ? "resourceTemplates" : kind;
        data[key] = inspected[key];
      }
      for (const failure of inspected.failures) failures.push({ kind: failure.method, code: failure.code, error: failure.message });
    }, flags.timeoutMs);
    if (failures.length > 0) {
      data.status = "partial";
      const unavailable = failures.some((failure) => failure.code === "transport-error"
        || failure.code === "discovery-output-limit" || failure.code === "timeout");
      if (unavailable) data.status = "error";
      void emitDiscoveryJson({
        ...fail("INTERNAL", `One or more MCP read-only inspection methods failed for ${server}`),
        data,
      });
      return 1;
    }
    if (!emitDiscoveryJson(ok(data))) return 1;
    return 0;
  } catch (error) {
    emitDiscoveryJson(fail(
      "INTERNAL",
      errorMessage(error),
      error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code : "inspection-error",
    ));
    return 1;
  }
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
    let args = argv;
    if (argv[0] === "--discover") args = ["discover", ...argv.slice(1)];
    else if (argv[0] === "--inspect" || argv[0] === "inspect") args = ["discover", ...argv.slice(1)];
    else if (argv[0] === "--list-tools" || argv[0] === "list-tools") args = ["discover", "tools", ...argv.slice(1)];
    else if (argv[0] === "--list-prompts" || argv[0] === "list-prompts") args = ["discover", "prompts", ...argv.slice(1)];
    const discoveryOp = args[0];
    if (discoveryOp === "discover" || discoveryOp === "read" || discoveryOp === "prompt") {
      return runMcpDiscovery(discoveryOp, args.slice(1), ctx.cwd);
    }
    if (discoveryOp === "list" && argv !== args) {
      return runMcpDiscovery("list", args.slice(1), ctx.cwd);
    }
    if (op === "serve-review") {
      const { serveReviewMcp } = await import("../../mcp/review-server.js");
      const { productionReviewMcpDeps } = await import("../../pr/review-mcp-transport.js");
      const handle = serveReviewMcp({ deps: productionReviewMcpDeps(ctx.cwd) });
      await new Promise<void>((resolve) => { handle.transport.onClose(() => resolve()); });
      await handle.close();
      return 0;
    }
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
      if (rest.some((arg) => arg === "--mcp-config" || arg === "--strict-config" || arg === "--strict-mcp-config"
        || arg === "--timeout-ms" || !arg.startsWith("-"))) {
        return runMcpDiscovery("list", rest, ctx.cwd);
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
