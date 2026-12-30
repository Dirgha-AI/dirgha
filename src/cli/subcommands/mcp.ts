/**
 * `dirgha mcp serve` — expose Dirgha's built-in tools as an MCP server
 * over stdio (newline-delimited JSON-RPC 2.0), using the same server and
 * transport types as the MCP client. A host spawns `dirgha mcp serve` and
 * sends `initialize`, `tools/list`, `resources/list`, `tools/call`, ...
 */

import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { stdout, stderr } from "node:process";
import { readFile } from "node:fs/promises";
import { emitJson, fail, ok } from "../json.js";
import { loadConfig } from "../config.js";
import { resolveConfiguredMcpSpecs } from "../headless-mcp.js";
import type { McpServerSpec } from "../../mcp/loader.js";
import {
  createMcpClient,
  MCP_DISCOVERY_MAX_BYTES,
  McpError,
  type McpClient,
} from "../../mcp/client.js";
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

function usage(): string {
  return [
    "usage: dirgha mcp serve",
    "       dirgha mcp list [server] [tools|resources|prompts|templates] [--json] [--mcp-config path]",
    "       dirgha mcp read <server> <uri> [--json] [--mcp-config path]",
    "  --timeout-ms <ms>    per-request timeout, 1..2147483647 milliseconds.",
    "  --strict-mcp-config  use only --mcp-config (required with this flag).",
    "  Serve Dirgha's built-in tools over MCP stdio (JSON-RPC 2.0).",
    "  Discovery commands emit one JSON ok/error envelope and close the MCP transport.",
    "  A host spawns this command; nothing is printed to stdout except MCP frames.",
  ].join("\n");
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
    if (flag === "--strict-mcp-config") {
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
  const boundedSpec = timeoutMs === undefined ? spec : { ...spec, timeoutMs };
  const client: McpClient = createMcpClient(boundedSpec, { discovery: true });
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
  operation: "list" | "read",
  argv: string[],
  cwd: string,
): Promise<number> {
  try {
    const flags = parseDiscoveryFlags(argv);
    const [server, selection, extra] = flags.positionals;
    if (operation === "read" && (!server || !selection || extra !== undefined)) {
      throw new Error("Usage: mcp read <server> <uri> [--json] [--mcp-config <path>]");
    }
    if (operation === "list" && extra !== undefined) {
      throw new Error("Usage: mcp list [server] [tools|resources|prompts|templates] [--json] [--mcp-config <path>]");
    }
    if (operation === "list" && selection !== undefined
      && !["tools", "resources", "prompts", "templates"].includes(selection)) {
      throw new Error(`Unknown MCP discovery kind: ${selection}`);
    }
    const registry = await discoveryRegistry(cwd, flags.configPath, flags.strict);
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
      data.serverInfo = initialized.serverInfo;
      const kinds = selection ? [selection as "tools"] : ["tools", "resources", "prompts", "templates"];
      for (const kind of kinds) {
        try {
          const key = kind === "templates" ? "resourceTemplates" : kind;
          data[key] = kind === "tools" ? await client.listTools()
            : kind === "resources" ? await client.listResources()
              : kind === "prompts" ? await client.listPrompts()
                : await client.listResourceTemplates();
        } catch (error) {
          failures.push({
            kind,
            code: error instanceof McpError ? error.code : "inspection-error",
            error: errorMessage(error),
          });
          data[kind === "templates" ? "resourceTemplates" : kind] = [];
        }
      }
    }, flags.timeoutMs);
    if (failures.length > 0) {
      data.status = "partial";
      const unavailable = failures.some((failure) => failure.code === "transport-error"
        || failure.code === "discovery-output-limit" || failure.code === "timeout");
      if (unavailable) data.status = "error";
      emitDiscoveryJson({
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
      error instanceof McpError ? error.code : "inspection-error",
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
  const tools = mcpToolsFromRegistry(registry, ctx);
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

export const mcpSubcommand: Subcommand = {
  name: "mcp",
  description: "Expose Dirgha tools as an MCP server over stdio, or inspect MCP",
  async run(argv, ctx): Promise<number> {
    if (argv.length === 0 || argv[0] === "help") {
      stderr.write(`${usage()}\n`);
      return argv.length === 0 ? 1 : 0;
    }
    if (argv.includes("--help") || argv.includes("-h")) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    const op = argv[0];
    if (op === "list" || op === "read") {
      return runMcpDiscovery(op, argv.slice(1), ctx.cwd);
    }
    if (op !== "serve") {
      stderr.write(`Unknown mcp command "${op}".\n${usage()}\n`);
      return 1;
    }
    const handle = serveDirghaMcp({ cwd: ctx.cwd });
    await new Promise<void>((resolve) => {
      handle.transport.onClose(() => resolve());
    });
    await handle.close();
    return 0;
  },
};
