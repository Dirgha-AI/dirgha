/**
 * M-06: the `list_mcp_resources` / `read_mcp_resource` tools over the shared
 * MCP client pool, plus the client's prompts/list and prompts/get methods.
 */

import { afterEach, describe, expect, it } from "vitest";
import { builtInTools } from "../../tools/index.js";
import { listMcpResourcesTool, readMcpResourceTool } from "../../tools/mcp-resources.js";
import { DefaultMcpClient, mcpPool, type McpClient, type McpTool } from "../client.js";
import { ScriptedTransport } from "./fake-transport.js";

afterEach(async () => {
  await mcpPool.closeAll();
});

function fakeClient(overrides: Partial<McpClient> = {}): McpClient {
  return {
    async initialize() {
      return { protocolVersion: "2024-11-05", serverInfo: { name: "f", version: "1" }, capabilities: {} };
    },
    async listTools(): Promise<McpTool[]> {
      return [];
    },
    async callTool() {
      return { content: [] };
    },
    async listResources() {
      return [
        { uri: "docs://a", name: "A", mimeType: "text/plain", description: "first" },
        { uri: "docs://b", mimeType: "application/pdf" },
      ];
    },
    async readResource(uri: string) {
      if (uri === "docs://b") return [{ uri, mimeType: "application/pdf", blob: "QUJD" }];
      return [{ uri, text: "body of a" }];
    },
    async close() {},
    ...overrides,
  };
}

describe("MCP resource tools (M-06)", () => {
  it("registers both resource tools as built-ins", () => {
    const names = builtInTools.map((t) => t.name);
    expect(names).toContain("list_mcp_resources");
    expect(names).toContain("read_mcp_resource");
  });

  it("lists resources of the pooled servers", async () => {
    mcpPool.register("srv", fakeClient());
    const all = await listMcpResourcesTool.execute({}, {} as never);
    expect(all.isError).toBe(false);
    expect(String(all.content)).toContain("srv  docs://a  A  text/plain  first");
    expect(String(all.content)).toContain("docs://b");
    const one = await listMcpResourcesTool.execute({ server: "srv" }, {} as never);
    expect(String(one.content)).toContain("docs://a");
    const nope = await listMcpResourcesTool.execute({ server: "missing" }, {} as never);
    expect(nope.isError).toBe(true);
  });

  it("reads a text resource and marks a binary one", async () => {
    mcpPool.register("srv", fakeClient());
    const text = await readMcpResourceTool.execute({ server: "srv", uri: "docs://a" }, {} as never);
    expect(text.isError).toBe(false);
    expect(String(text.content)).toBe("body of a");
    const binary = await readMcpResourceTool.execute({ server: "srv", uri: "docs://b" }, {} as never);
    expect(String(binary.content)).toContain("binary resource docs://b (application/pdf)");
    const missing = await readMcpResourceTool.execute({ server: "srv" }, {} as never);
    expect(missing.isError).toBe(true);
    const noServer = await readMcpResourceTool.execute({ server: "x", uri: "docs://a" }, {} as never);
    expect(noServer.isError).toBe(true);
  });

  it("the client exposes prompts/list and prompts/get", async () => {
    const transport = new ScriptedTransport((msg, reply) => {
      if (msg.method === "prompts/list") {
        reply({ prompts: [{ name: "summarize", description: "Summarize", arguments: [{ name: "topic" }] }] });
      }
      if (msg.method === "prompts/get") {
        reply({
          description: "Summarize",
          messages: [{ role: "user", content: { type: "text", text: `Summarize ${(msg.params as { arguments: { topic: string } }).arguments.topic}` } }],
        });
      }
    });
    const client = new DefaultMcpClient(transport);
    const prompts = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["summarize"]);
    const result = await client.getPrompt("summarize", { topic: "launch" });
    expect(result.messages[0]).toEqual({
      role: "user",
      content: { type: "text", text: "Summarize launch" },
    });
  });
});
