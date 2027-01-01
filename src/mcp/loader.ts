/**
 * Spawn every MCP server defined in `config.mcpServers`, bridge their
 * tools into a tool registry, and return cleanup callbacks.
 *
 * Shape mirrors the standard `mcpServers` config so existing setups
 * port over verbatim. Failures spawning one server don't break others
 * — we surface a warning per failed server and continue.
 */

import { StdioTransport, HttpTransport, type Transport } from './transport.js';
import { DefaultMcpClient, resolveMcpTimeouts, resolveRequestTimeoutMs, type McpTimeouts } from './client.js';
import { oauthBearerProvider } from './oauth.js';
import { bridgeMcpTools } from './tool-bridge.js';
import type { Tool } from '../tools/registry.js';

/**
 * MCP server config — discriminated by the presence of `url` (HTTP)
 * or `command` (stdio). Mirrors the standard `mcpServers` block:
 *
 *   "fs":     { "command": "npx", "args": ["..."] }     // stdio
 *   "remote": { "url": "https://mcp.example.com/v1" }   // HTTP/SSE
 */
export type McpServerSpec =
  | {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
      /** Per-request JSON-RPC timeout in ms (default 30000). */
      timeoutMs?: number;
      /** Per-phase timeout overrides (startup / catalog / execution). */
      timeout?: Partial<McpTimeouts>;
    }
  | {
      url: string;
      bearerToken?: string;
      /** Async OAuth-style refresh hook — called before every request. */
      bearerProvider?: () => Promise<string | undefined> | string | undefined;
      headers?: Record<string, string>;
      /** Transport + per-request timeout in ms (default 30000). */
      timeoutMs?: number;
      /** Per-phase timeout overrides (startup / catalog / execution). */
      timeout?: Partial<McpTimeouts>;
    };

export interface LoadedMcp {
  tools: Tool[];
  /** Server instructions from initialize, keyed by server name. */
  instructions: Record<string, string>;
  shutdown: () => Promise<void>;
}

export async function loadMcpServers(servers: Record<string, McpServerSpec>, opts: { onWarn?: (msg: string) => void } = {}): Promise<LoadedMcp> {
  const allTools: Tool[] = [];
  const instructions: Record<string, string> = {};
  const closers: Array<() => Promise<void>> = [];

  for (const [name, spec] of Object.entries(servers)) {
    let client: DefaultMcpClient | undefined;
    try {
      let transport: Transport;
      if ('url' in spec) {
        const bearerProvider =
          spec.bearerToken === undefined
            ? spec.bearerProvider ?? oauthBearerProvider(name)
            : spec.bearerProvider;
        transport = new HttpTransport({
          url: spec.url,
          ...(spec.bearerToken !== undefined ? { bearerToken: spec.bearerToken } : {}),
          ...(bearerProvider !== undefined ? { bearerProvider } : {}),
          ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
          ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        });
      } else {
        transport = new StdioTransport({
          command: spec.command,
          ...(spec.args !== undefined ? { args: spec.args } : {}),
          ...(spec.env !== undefined ? { env: spec.env } : {}),
          ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        });
      }
      client = new DefaultMcpClient(
        transport,
        spec.timeout !== undefined
          ? { timeouts: resolveMcpTimeouts({ timeoutMs: spec.timeoutMs, timeout: spec.timeout }) }
          : { requestTimeoutMs: resolveRequestTimeoutMs(spec) },
      );
      await client.initialize();
      if (client.serverInstructions) instructions[name] = client.serverInstructions;
      const bridged = await bridgeMcpTools(client, { serverName: name });
      allTools.push(...bridged);
      closers.push(() => client?.close() ?? Promise.resolve());
    } catch (err) {
      // Initialization may fail after the stdio child has spawned. Do not
      // strand it just because no tool made it into the returned registry.
      await client?.close().catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      opts.onWarn?.(`mcp[${name}] failed to start: ${msg}`);
    }
  }

  return {
    tools: allTools,
    instructions,
    shutdown: async () => { await Promise.allSettled(closers.map(c => c())); },
  };
}
