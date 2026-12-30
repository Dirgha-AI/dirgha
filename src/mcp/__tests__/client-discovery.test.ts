/* Licensed under the Apache License, Version 2.0. */
import { describe, expect, it, vi } from "vitest";
import { DefaultMcpClient } from "../client.js";
import { createLoopbackTransportPair } from "../server.js";

function fixture(
  onRequest: (request: { id?: number; method: string; params?: unknown }) => unknown,
  onReply?: (message: unknown) => void,
) {
  const [server, client] = createLoopbackTransportPair();
  server.onMessage((raw) => {
    onReply?.(raw);
    const request = raw as { id?: number; method?: string; params?: unknown };
    if (typeof request.method !== "string") return;
    const result = onRequest(request as { id?: number; method: string; params?: unknown });
    if (result !== undefined && request.id !== undefined) {
      void server.send({ jsonrpc: "2.0", id: request.id, result });
    }
  });
  return { client, server };
}

describe("MCP client discovery", () => {
  it("advertises resources, prompts, named clients and host-supplied roots", async () => {
    let initialize: unknown;
    let roots: unknown;
    const { client: transport, server } = fixture((request) => {
      if (request.method === "initialize") {
        initialize = request.params;
        return { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1" } };
      }
      return {};
    }, (raw) => {
      if ((raw as { id?: number }).id === 99 && "result" in (raw as object)) roots = raw;
    });
    const client = new DefaultMcpClient(transport);
    const params = (await client.initialize()) as unknown;
    expect(params).toEqual({ capabilities: {}, serverInfo: { name: "fixture", version: "1" }, protocolVersion: "2024-11-05" });
    expect(initialize).toMatchObject({
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: "dirgha-cli" },
    });
    await server.send({ jsonrpc: "2.0", id: 99, method: "roots/list" });
    await vi.waitFor(() => expect(roots).toMatchObject({ id: 99, result: { roots: [] } }));
    await client.close();
  });

  it("lists prompts and templates, reads resources, and gets real prompt arguments", async () => {
    const { client: transport } = fixture((request) => {
      if (request.method === "prompts/list") return { prompts: [{ name: "briefing" }] };
      if (request.method === "resources/templates/list") return { resourceTemplates: [{ uriTemplate: "fixture://{id}" }] };
      if (request.method === "resources/read") return { contents: [{ uri: "fixture://readme", text: "real contents" }] };
      if (request.method === "prompts/get") return {
        messages: [{ role: "user", content: { type: "text", text: (request.params as { arguments: { topic: string } }).arguments.topic } }],
      };
      return {};
    });
    const client = new DefaultMcpClient(transport);
    await expect(client.listPrompts()).resolves.toEqual([{ name: "briefing" }]);
    await expect(client.listResourceTemplates()).resolves.toEqual([{ uriTemplate: "fixture://{id}" }]);
    await expect(client.readResource("fixture://readme")).resolves.toEqual([{ uri: "fixture://readme", text: "real contents" }]);
    await expect(client.getPrompt("briefing", { topic: "roots" })).resolves.toEqual({
      messages: [{ role: "user", content: { type: "text", text: "roots" } }],
    });
    await client.close();
  });

  it("sends the initialized notification after the response and before discovery", async () => {
    const methods: string[] = [];
    const { client: transport } = fixture((request) => {
      if (request.id !== undefined) methods.push(request.method);
      if (request.method === "initialize") {
        return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } };
      }
      if (!methods.includes("notifications/initialized") && request.id !== undefined) {
        throw new Error("request before notifications/initialized");
      }
      return { tools: [] };
    }, (raw) => {
      const event = raw as { id?: number; method?: string };
      if (event.id === undefined && typeof event.method === "string") methods.push(event.method);
    });
    const client = new DefaultMcpClient(transport, { maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listTools()).resolves.toEqual([]);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    await client.close();
  });

  it("does not request discovery when the initialized notification cannot be written", async () => {
    const { client: transport, server } = fixture(() => ({
      protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "strict", version: "1" },
    }));
    const client = new DefaultMcpClient(transport);
    const originalSend = transport.send.bind(transport);
    const send = vi.spyOn(transport, "send").mockImplementation(async (message: unknown) => {
      if ((message as { id?: number }).id === undefined) throw new Error("notification write refused");
      return originalSend(message);
    });
    await expect(client.initialize()).rejects.toThrow("notification write refused");
    await client.close();
    send.mockRestore();
    await server.close();
  });

  it("refuses oversized discovery replies and cumulative pages", async () => {
    let calls = 0;
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") {
        return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } };
      }
      calls += 1;
      return { tools: [{ name: "x".repeat(128), inputSchema: {} }], nextCursor: `page-${calls}` };
    });
    const client = new DefaultMcpClient(transport, { maxResponseBytes: 384 });
    await client.initialize();
    await expect(client.listTools()).rejects.toThrow("384-byte bound");
    expect(calls).toBeGreaterThan(1);
    await client.close();
  });

  it("stops a never-ending distinct cursor after exactly 100 requests", async () => {
    let calls = 0;
    const { client: transport } = fixture(() => {
      calls += 1;
      return { tools: [], nextCursor: `page-${calls}` };
    });
    const client = new DefaultMcpClient(transport, { maxResponseBytes: 1024 });
    await expect(client.listTools()).rejects.toThrow("100-page bound");
    expect(calls).toBe(100);
    await client.close();
  });

  it("does not leak an oversized resource body into the error", async () => {
    const { client: transport } = fixture((request) => {
      if (request.method === "resources/read") {
        return { contents: [{ uri: "fixture://large", text: "x".repeat(2048) }] };
      }
      return {};
    });
    const client = new DefaultMcpClient(transport, { maxResponseBytes: 128 });
    await expect(client.readResource("fixture://large")).rejects.toThrow("128-byte bound");
    await client.close();
  });

  it("follows paged tool results without changing the existing array contract", async () => {
    const cursors: unknown[] = [];
    const { client: transport } = fixture((request) => {
      if (request.method !== "tools/list") return {};
      const cursor = (request.params as { cursor?: string } | undefined)?.cursor;
      cursors.push(cursor);
      return cursor ? { tools: [{ name: "second", inputSchema: {} }] }
        : { tools: [{ name: "first", inputSchema: {} }], nextCursor: "second-page" };
    });
    const client = new DefaultMcpClient(transport);
    await expect(client.listTools()).resolves.toMatchObject([{ name: "first" }, { name: "second" }]);
    expect(cursors).toEqual([undefined, "second-page"]);
    await client.close();
  });

  it("rejects repeated and non-string cursors", async () => {
    let calls = 0;
    let nextCursor: unknown = "repeated";
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") {
        return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cursor", version: "1" } };
      }
      calls += 1;
      return { tools: [], nextCursor };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listTools()).rejects.toMatchObject({ code: "protocol-error", message: expect.stringMatching(/repeated/) });
    expect(calls).toBe(3);
    nextCursor = 42;
    await expect(client.listTools()).rejects.toMatchObject({ code: "protocol-error", message: expect.stringMatching(/invalid cursor/) });
    await client.close();
  });

  it("does not send discovery requests for capabilities absent after initialization", async () => {
    const methods: string[] = [];
    const { client: transport } = fixture((request) => {
      methods.push(request.method);
      if (request.method === "initialize") {
        return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "limited", version: "1" } };
      }
      return { tools: [] };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listResources()).rejects.toMatchObject({ code: "capability-unsupported" });
    await expect(client.listResourceTemplates()).rejects.toMatchObject({ code: "capability-unsupported" });
    await expect(client.readResource("fixture://not-advertised")).rejects.toMatchObject({ code: "capability-unsupported" });
    await expect(client.listPrompts()).rejects.toMatchObject({ code: "capability-unsupported" });
    await expect(client.getPrompt("not-advertised")).rejects.toMatchObject({ code: "capability-unsupported" });
    await expect(client.listTools()).resolves.toEqual([]);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    await client.close();
  });
});
