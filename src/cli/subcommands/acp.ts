/**
 * `dirgha acp` — serve Dirgha over the Agent Client Protocol (ACP) on stdio.
 *
 * Any ACP-speaking agent or IDE can spawn this verb and drive a Dirgha
 * session: `initialize`, `session/new`, `session/prompt`, `session/cancel`
 * and `shutdown` are newline-delimited JSON-RPC 2.0 on stdio. The wire
 * framing and the agent loop live in `src/acp/server.ts`; this verb only
 * builds the runtime context and hands it the transport.
 */

import { stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import type { Subcommand } from "./index.js";
import { loadConfig, type DirghaConfig } from "../config.js";
import { createToolRegistry, type ToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { ProviderRegistry } from "../../providers/index.js";
import { createSessionStore, type SessionStore } from "../../context/session.js";
import { AcpServer } from "../../acp/server.js";

function usage(): string {
  return [
    "usage: dirgha acp",
    "  Serve Dirgha over the Agent Client Protocol (ACP) on stdio.",
    "  JSON-RPC 2.0 lines on stdin/stdout: initialize, session/new,",
    "  session/prompt, session/cancel, shutdown.",
  ].join("\n");
}

export interface AcpSubcommandDeps {
  registry?: ToolRegistry;
  providers?: ProviderRegistry;
  sessions?: SessionStore;
  config?: DirghaConfig;
  /** Transport overrides for tests; default stdin/stdout. */
  input?: Readable;
  output?: Writable;
  requestTimeoutMs?: number;
}

export function createAcpSubcommand(deps: AcpSubcommandDeps = {}): Subcommand {
  return {
    name: "acp",
    description: "Serve Dirgha over the Agent Client Protocol (ACP) on stdio",
    async run(argv, ctx): Promise<number> {
      if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
        stdout.write(`${usage()}\n`);
        return 0;
      }
      const config = deps.config ?? (await loadConfig(ctx.cwd));
      const server = new AcpServer({
        registry: deps.registry ?? createToolRegistry(builtInTools),
        providers: deps.providers ?? new ProviderRegistry(),
        sessions: deps.sessions ?? createSessionStore(),
        config,
        cwd: ctx.cwd,
        ...(deps.input ? { input: deps.input } : {}),
        ...(deps.output ? { output: deps.output } : {}),
        ...(deps.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: deps.requestTimeoutMs }
          : {}),
      });
      const bridge = server.start();
      await bridge.closed;
      await server.close();
      return 0;
    },
  };
}

export const acpSubcommand = createAcpSubcommand();
