/**
 * MCP resource tools — `list_mcp_resources` and `read_mcp_resource`.
 *
 * They read from the process-wide MCP client pool (`mcpPool`), which the
 * `/mcp connect` command, the CLI verbs and the headless loader populate.
 * Read-only: listing returns uri/name/mime/description rows, reading returns
 * the text of one resource and marks base64 blobs instead of inlining them.
 */

import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { mcpPool } from "../mcp/client.js";

const MAX_RESOURCE_CHARS = 50_000;

function fail(tool: string, message: string): ToolResult {
  return { content: `${tool} failed: ${message}`, isError: true };
}

export const listMcpResourcesTool: Tool = {
  name: "list_mcp_resources",
  description:
    "List resources advertised by connected MCP servers (uri, name, mimeType, description). " +
    "Pass `server` to narrow to one server.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "MCP server name (default: every connected server)" },
    },
  },
  timeoutMs: 60_000,
  async execute(rawInput: unknown): Promise<ToolResult> {
    const server = (rawInput as { server?: unknown } | null)?.server;
    const names =
      typeof server === "string" && server.length > 0 ? [server] : mcpPool.names();
    if (names.length === 0) return { content: "No MCP servers connected.", isError: false };
    const lines: string[] = [];
    for (const name of names) {
      const client = mcpPool.get(name);
      if (!client) return fail("list_mcp_resources", `no connected MCP server named "${name}"`);
      try {
        const resources = await client.listResources();
        if (resources.length === 0) {
          lines.push(`${name}: (no resources)`);
          continue;
        }
        for (const r of resources) {
          lines.push(
            [name, r.uri, r.name ?? "-", r.mimeType ?? "-", r.description ?? "-"].join("  "),
          );
        }
      } catch (err) {
        return fail("list_mcp_resources", `${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { content: lines.join("\n"), isError: false };
  },
};

export const readMcpResourceTool: Tool = {
  name: "read_mcp_resource",
  description: "Read one resource from a connected MCP server by uri.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "MCP server name" },
      uri: { type: "string", description: "Resource uri" },
    },
    required: ["server", "uri"],
  },
  timeoutMs: 60_000,
  async execute(rawInput: unknown): Promise<ToolResult> {
    const input = (rawInput ?? {}) as { server?: unknown; uri?: unknown };
    if (typeof input.server !== "string" || input.server.length === 0) {
      return fail("read_mcp_resource", "`server` must be a non-empty string");
    }
    if (typeof input.uri !== "string" || input.uri.length === 0) {
      return fail("read_mcp_resource", "`uri` must be a non-empty string");
    }
    const client = mcpPool.get(input.server);
    if (!client) return fail("read_mcp_resource", `no connected MCP server named "${input.server}"`);
    try {
      const contents = await client.readResource(input.uri);
      if (contents.length === 0) return { content: "(empty resource)", isError: false };
      const parts = contents.map((c) => {
        if (typeof c.text === "string") {
          return c.text.length > MAX_RESOURCE_CHARS
            ? `${c.text.slice(0, MAX_RESOURCE_CHARS)}\n[truncated at ${MAX_RESOURCE_CHARS} characters]`
            : c.text;
        }
        if (typeof c.blob === "string") {
          return `[binary resource ${c.uri}${c.mimeType ? ` (${c.mimeType})` : ""}, ${c.blob.length} base64 chars]`;
        }
        return `[resource ${c.uri} has no content]`;
      });
      return { content: parts.join("\n"), isError: false };
    } catch (err) {
      return fail("read_mcp_resource", err instanceof Error ? err.message : String(err));
    }
  },
};
