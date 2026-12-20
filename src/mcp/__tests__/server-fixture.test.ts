/**
 * MCP server mode round-trip: the real DefaultMcpClient talks to McpServer
 * over an in-memory transport pair (no subprocess), covering initialize,
 * tools/list, tools/call, resources/list, resources/read, permission
 * gating and error paths. A separate case drives StdioServerTransport
 * with plain streams.
 */

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { DefaultMcpClient } from "../client.js";
import {
  McpServer,
  StdioServerTransport,
  createLoopbackTransportPair,
  type McpServerResource,
  type McpServerTool,
} from "../server.js";

function fixtureTools(): McpServerTool[] {
  return [
    {
      name: "echo",
      description: "Echo text back",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      handler: (args) => {
        const text = (args as { text?: string }).text ?? "";
        return { content: [{ type: "text", text }] };
      },
    },
    {
      name: "explode",
      description: "Always throws",
      inputSchema: { type: "object" },
      handler: () => {
        throw new Error("kaboom");
      },
    },
  ];
}

function fixtureResources(): McpServerResource[] {
  return [
    {
      uri: "dirgha://readme",
      name: "README",
      description: "Project readme",
      mimeType: "text/markdown",
      read: () => [
        { uri: "dirgha://readme", mimeType: "text/markdown", text: "# Dirgha" },
      ],
    },
  ];
}

describe("MCP server fixture", () => {
  it("round-trips initialize, tools and resources with the real client", async () => {
    const [serverSide, clientSide] = createLoopbackTransportPair();
    const server = new McpServer(serverSide, {
      serverInfo: { name: "dirgha-test", version: "9.9.9" },
      tools: fixtureTools(),
      resources: fixtureResources(),
    });
    const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });

    const init = await client.initialize();
    expect(init.serverInfo).toEqual({ name: "dirgha-test", version: "9.9.9" });
    expect(init.capabilities).toHaveProperty("tools");
    expect(init.capabilities).toHaveProperty("resources");

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "explode"]);
    expect(tools[0]!.inputSchema).toMatchObject({ type: "object" });

    const echoed = await client.callTool("echo", { text: "hello mcp" });
    expect(echoed.isError).toBe(false);
    expect(echoed.content[0]!.text).toBe("hello mcp");

    const exploded = await client.callTool("explode", {});
    expect(exploded.isError).toBe(true);
    expect(exploded.content[0]!.text).toMatch(/kaboom/);

    const resources = await client.listResources();
    expect(resources).toEqual([
      {
        uri: "dirgha://readme",
        name: "README",
        description: "Project readme",
        mimeType: "text/markdown",
      },
    ]);
    const contents = await client.readResource("dirgha://readme");
    expect(contents[0]!.text).toBe("# Dirgha");

    await client.close();
    await server.close();
  });

  it("gates tools through authorizeTool", async () => {
    const [serverSide, clientSide] = createLoopbackTransportPair();
    const server = new McpServer(serverSide, {
      tools: fixtureTools(),
      authorizeTool: (name) => name === "echo",
    });
    const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });
    await client.initialize();

    const allowed = await client.callTool("echo", { text: "ok" });
    expect(allowed.isError).toBe(false);

    const denied = await client.callTool("explode", {});
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toMatch(/Permission denied/);

    await client.close();
    await server.close();
  });

  it("returns JSON-RPC errors for unknown tools, resources and methods", async () => {
    const [serverSide, clientSide] = createLoopbackTransportPair();
    const server = new McpServer(serverSide, { tools: fixtureTools() });
    const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });
    await client.initialize();

    await expect(client.callTool("nope", {})).rejects.toThrow(/Unknown tool: nope/);
    await expect(client.readResource("dirgha://nope")).rejects.toThrow(
      /Unknown resource/,
    );

    // A raw request for an unhandled method surfaces -32601.
    const reply = new Promise<unknown>((resolve) => {
      clientSide.onMessage((message) => resolve(message));
    });
    await clientSide.send({ jsonrpc: "2.0", id: 99, method: "no/such" });
    await expect(reply).resolves.toMatchObject({
      id: 99,
      error: { code: -32601 },
    });

    await client.close();
    await server.close();
  });

  it("serves over StdioServerTransport with stream input/output", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new StdioServerTransport({ input, output });
    const server = new McpServer(transport, { tools: fixtureTools() });

    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    );
    input.write("not json\n");
    await new Promise((resolve) => setImmediate(resolve));
    await server.idle();

    const replies = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: unknown });
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
    expect((replies[1]!.result as { tools: unknown[] }).tools).toHaveLength(2);

    await server.close();
  });
});
