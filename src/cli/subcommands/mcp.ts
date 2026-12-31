/**
 * `dirgha mcp serve` — expose Dirgha's built-in tools as an MCP server
 * over stdio (newline-delimited JSON-RPC 2.0), using the same server and
 * transport types as the MCP client. A host spawns `dirgha mcp serve` and
 * sends `initialize`, `tools/list`, `resources/list`, `tools/call`, ...
 */

import { createRequire } from "node:module";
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

export const mcpSubcommand: Subcommand = {
  name: "mcp",
  description: "Expose Dirgha tools as an MCP server over stdio, or inspect MCP",
  async run(argv, ctx): Promise<number> {
    if (argv.length === 0 || argv[0] === "help") {
      stderr.write(`${usage()}\n`);
      return argv.length === 0 ? 1 : 0;
    }
    // Only a bare --help/-h is help; --help=true is a boolean given a value.
    if (argv.some((arg) => arg === "--help" || arg === "-h")) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    const op = argv[0];
    if (op !== "serve") {
      stderr.write(`Unknown mcp command "${op}".\n${usage()}\n`);
      return 1;
    }
    const optionError = mcpServeOptionError(argv.slice(1));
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
  },
};
