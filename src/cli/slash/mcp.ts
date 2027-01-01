import type { SlashCommand } from "./types.js";
import { StdioTransport, HttpTransport } from "../../mcp/transport.js";
import {
  DefaultMcpClient,
  type McpClient,
  type McpPrompt,
  type McpTool,
} from "../../mcp/client.js";
import { mcpPool } from "../../mcp/client.js";
import {
  addMcpServer,
  removeMcpServer,
  loadMcpConfig,
} from "../../mcp/mcp-config.js";
import { McpEventChannel } from "../../mcp/events.js";
import { McpSessionConsumer } from "../../mcp/session-events.js";

interface McpConnection {
  name: string;
  client: McpClient;
  tools: McpTool[];
  /** Prompt templates advertised by this server (M-07). */
  prompts: McpPrompt[];
  /** Receives this server's pushes into the live session (CLI-36). */
  consumer?: McpSessionConsumer;
  /** Detaches the client notification handler on disconnect. */
  detach?: () => void;
}

/** The command name an MCP prompt is exposed under: `<server>:<prompt>`. */
export function mcpPromptCommandName(server: string, prompt: string): string {
  return `${server}:${prompt}`;
}

/** Parse `key=value` prompt arguments. */
export function parsePromptArgs(args: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq > 0) out[arg.slice(0, eq)] = arg.slice(eq + 1);
  }
  return out;
}

function renderPromptMessages(messages: Array<{ role: string; content: unknown }>): string {
  return messages
    .map((m) => {
      const content = m.content as { text?: unknown } | null;
      const text = content && typeof content.text === "string" ? content.text : "";
      return `[${m.role}] ${text}`;
    })
    .join("\n");
}

async function runPromptCommand(conn: McpConnection, promptName: string, rawArgs: readonly string[]): Promise<string> {
  if (!conn.client.getPrompt) return `Server "${conn.name}" does not support prompts.`;
  try {
    const result = await conn.client.getPrompt(promptName, parsePromptArgs(rawArgs));
    return renderPromptMessages(result.messages);
  } catch (err) {
    return `Prompt "${conn.name}:${promptName}" failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const connections = new Map<string, McpConnection>();

export const mcpCommand: SlashCommand = {
  name: "mcp",
  aliases: ["mcps"],
  description:
    "Manage MCP connections: /mcp connect | /mcp list | /mcp disconnect | /mcp saved",
  async execute(args, ctx) {
    const sub = args[0];

    if (!sub) {
      return [
        "MCP Commands:",
        "  /mcp connect <http|stdio> <name> <url|command> [args...]",
        "  /mcp list                List connected servers and their tools",
        "  /mcp prompts [name]      List MCP prompts as <server>:<prompt> commands",
        "  /mcp <server>:<prompt> [key=value ...]  Run an MCP prompt",
        "  /mcp disconnect [name]   Disconnect (all if no name)",
        "  /mcp saved               List servers saved in ~/.dirgha/mcp.json",
        "",
        "  Examples:",
        "  /mcp connect http my-server https://mcp.example.com/v1",
        "  /mcp connect stdio my-fs npx -y @modelcontextprotocol/server-filesystem /tmp",
      ].join("\n");
    }

    // `<server>:<prompt>` runs that prompt (M-07).
    if (sub.includes(":")) {
      const sep = sub.indexOf(":");
      const serverName = sub.slice(0, sep);
      const promptName = sub.slice(sep + 1);
      const conn = connections.get(serverName);
      if (!conn) return `No MCP server connected with name "${serverName}".`;
      const known = conn.prompts.some((p) => p.name === promptName);
      if (!known) return `Server "${serverName}" has no prompt "${promptName}".`;
      return await runPromptCommand(conn, promptName, args.slice(1));
    }

    if (sub === "prompts") {
      const only = args[1];
      const rows: string[] = [];
      for (const [name, conn] of connections) {
        if (only && only !== name) continue;
        for (const prompt of conn.prompts) {
          const argList = (prompt.arguments ?? []).map((a) => `${a.name}${a.required ? "" : "?"}=<value>`).join(" ");
          rows.push(`  ${mcpPromptCommandName(name, prompt.name)}${argList ? ` ${argList}` : ""}  ${prompt.description ?? ""}`.trimEnd());
        }
      }
      return rows.length > 0 ? `MCP Prompts:\n${rows.join("\n")}` : "No MCP prompts available.";
    }

    if (sub === "connect") {
      const type = args[1];
      const name = args[2];
      const target = args[3];

      if (!type || !name || !target) {
        return "Usage: /mcp connect <http|stdio> <name> <url|command>";
      }

      if (connections.has(name)) {
        return `Server "${name}" is already connected. Use /mcp disconnect ${name} first.`;
      }

      try {
        let client: McpClient;

        if (type === "http") {
          const transport = new HttpTransport({ url: target });
          client = new DefaultMcpClient(transport);
        } else if (type === "stdio") {
          const transport = new StdioTransport({
            command: target,
            args: args.slice(4),
          });
          client = new DefaultMcpClient(transport);
        } else {
          return `Unknown type "${type}". Valid types: http, stdio`;
        }

        await client.initialize();
        const tools = await client.listTools();
        const prompts = client.listPrompts ? await client.listPrompts().catch(() => []) : [];

        // CLI-36: a connected server's pushes belong in the running session,
        // not in a dropped handler. Headless contexts have no session, so the
        // connection still works but nothing is subscribed.
        const session = ctx.getSession();
        let consumer: McpSessionConsumer | undefined;
        let detach: (() => void) | undefined;
        if (session) {
          consumer = new McpSessionConsumer({
            channel: new McpEventChannel(),
            session,
          });
          const onNotification = client.onNotification;
          if (onNotification) {
            const channelSink = consumer;
            detach = onNotification.call(client, (event) => {
              channelSink.push(event);
            });
          }
          consumer.start();
        }

        connections.set(name, { name, client, tools, prompts, consumer, detach });
        mcpPool.register(name, client, tools);

        // Persist to ~/.dirgha/mcp.json so the server reconnects on next boot.
        if (type === "http") {
          await addMcpServer(name, { type: "http", url: target });
        } else {
          await addMcpServer(name, {
            type: "stdio",
            command: target,
            args: args.slice(4).length > 0 ? args.slice(4) : undefined,
          });
        }

        const lines = [
          `Connected to MCP server: ${name}`,
          tools.length > 0
            ? `Tools available: ${tools.map((t) => `${name}_${t.name}`).join(", ")}`
            : "(no tools exposed)",
        ];
        if (prompts.length > 0) {
          lines.push(
            `Prompts available: ${prompts.map((p) => mcpPromptCommandName(name, p.name)).join(", ")}`,
          );
        }
        return lines.join("\n");
      } catch (err) {
        return `Connection failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (sub === "list") {
      if (connections.size === 0) return "No MCP servers connected.";

      let out = "Connected MCP Servers:\n";
      for (const [name, conn] of connections) {
        out += `  ${name}  (${conn.tools.length} tools)\n`;
        for (const tool of conn.tools) {
          out += `    ${name}_${tool.name}: ${tool.description ?? "(no description)"}\n`;
        }
      }
      return out;
    }

    if (sub === "disconnect") {
      const name = args[1];
      if (name) {
        const conn = connections.get(name);
        if (!conn) return `No MCP server connected with name "${name}".`;
        // Drop the session listener before the client so no push can arrive
        // after the consumer is closed.
        conn.detach?.();
        conn.consumer?.close();
        await conn.client.close();
        connections.delete(name);
        await mcpPool.close(name);
        // Remove from persistent config.
        await removeMcpServer(name);
        return `Disconnected MCP server: ${name}`;
      }
      const count = connections.size;
      const names = [...connections.keys()];
      for (const [, c] of connections) {
        c.detach?.();
        c.consumer?.close();
        await c.client.close();
      }
      connections.clear();
      await mcpPool.closeAll();
      // Remove all from persistent config.
      await Promise.all(names.map((n) => removeMcpServer(n)));
      return `Disconnected all MCP servers (${count}).`;
    }

    if (sub === "saved") {
      const saved = await loadMcpConfig();
      const entries = Object.entries(saved);
      if (entries.length === 0) return "No servers saved in ~/.dirgha/mcp.json.";
      let out = "Saved MCP Servers (~/.dirgha/mcp.json):\n";
      for (const [n, entry] of entries) {
        if (entry.type === "http") {
          out += `  ${n}  [http]  url=${entry.url ?? "(missing)"}\n`;
        } else {
          const cmdStr = [entry.command, ...(entry.args ?? [])].join(" ");
          out += `  ${n}  [stdio]  ${cmdStr}\n`;
        }
      }
      return out;
    }

    return `Unknown subcommand "${sub}". Use /mcp for help.`;
  },
};
