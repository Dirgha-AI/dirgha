/* Licensed under the Apache License, Version 2.0. */
import { describe, expect, it, vi } from "vitest";
import { DefaultMcpClient, createMcpClient } from "../client.js";
import { createLoopbackTransportPair } from "../server.js";
import type { Transport } from "../transport.js";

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

  it("bounds the full handshake when the initialized notification never finishes writing", async () => {
    const handlers: Array<(message: unknown) => void> = [];
    const sent: unknown[] = [];
    const transport: Transport = {
      onMessage: (handler) => handlers.push(handler),
      send: (message) => {
        sent.push(message);
        const request = message as { id?: number; method?: string };
        if (request.method === "initialize") {
          queueMicrotask(() => {
            for (const handler of handlers) handler({
              jsonrpc: "2.0", id: request.id,
              result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "blocked", version: "1" } },
            });
          });
          return Promise.resolve();
        }
        if (request.method === "notifications/initialized") {
          return new Promise<void>(() => {}); // permanently blocked write/backpressure
        }
        return Promise.resolve();
      },
      close: vi.fn(async () => {}),
    };
    const client = new DefaultMcpClient(transport, {
      discovery: true, requestTimeoutMs: 10_000, initializationTimeoutMs: 40,
    });
    await expect(client.initialize()).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("40ms") });
    expect(transport.close).toHaveBeenCalledOnce();
    expect(sent.map((message) => (message as { method?: string }).method)).toEqual([
      "initialize", "notifications/initialized",
    ]);
    await expect(client.listTools()).rejects.toMatchObject({ code: "capability-unsupported" });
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

  it.each([0, false, null])("rejects a falsy non-string discovery cursor: %s", async (nextCursor) => {
    const requests: unknown[] = [];
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cursor", version: "1" },
      };
      if (request.method !== "tools/list") return {};
      requests.push(request.params);
      return { tools: [], nextCursor };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listTools()).rejects.toMatchObject({ code: "protocol-error", message: expect.stringMatching(/invalid cursor/) });
    expect(requests).toEqual([undefined]);
    await client.close();
  });

  it("follows a valid empty-string cursor rather than silently truncating discovery", async () => {
    let requests = 0;
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cursor", version: "1" },
      };
      requests += 1;
      return requests === 1 ? { tools: [], nextCursor: "" } : { tools: [{ name: "second", inputSchema: {} }] };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listTools()).resolves.toEqual([{ name: "second", inputSchema: {} }]);
    expect(requests).toBe(2);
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

  it("fails an exited discovery server instead of respawning it", async () => {
    const client = createMcpClient({
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
    }, { discovery: true, requestTimeoutMs: 3_000 });
    await expect(client.initialize()).rejects.toMatchObject({ code: "transport-error" });
    await client.close();
  });

  it("refuses elicitation and other unsupported server requests without exposing roots", async () => {
    const replies: Array<{ id?: number; error?: { code: number; message: string } }> = [];
    const { client: transport, server } = fixture(() => undefined, (raw) => {
      if (typeof raw === "object" && raw !== null && "error" in raw) {
        replies.push(raw as { id?: number; error?: { code: number; message: string } });
      }
    });
    const client = new DefaultMcpClient(transport, { discovery: true });
    await server.send({ jsonrpc: "2.0", id: 100, method: "elicitation/create", params: {} });
    await server.send({ jsonrpc: "2.0", id: 101, method: "sampling/createMessage", params: {} });
    await vi.waitFor(() => expect(replies.map((reply) => reply.id)).toEqual([100, 101]));
    expect(replies.every((reply) => reply.error?.code === -32601)).toBe(true);
    expect(replies.every((reply) => reply.error?.message === "MCP client supports only its explicitly configured roots/list response")).toBe(true);
    await client.close();
  });

  it("fails a malformed discovery frame as a protocol error instead of considering it valid", async () => {
    const client = createMcpClient({
      command: process.execPath,
      args: ["-e", "process.stdout.write('{not-json\\n');setInterval(() => {}, 1000)"],
    }, { discovery: true, requestTimeoutMs: 1_000 });
    await expect(client.initialize()).rejects.toMatchObject({ code: "protocol-error" });
    await client.close();
  });

  it("rejects malformed discovery replies instead of turning them into empty success", async () => {
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "malformed", version: "1" },
      };
      if (request.method === "tools/list") return {};
      if (request.method === "prompts/list") return { prompts: [{}] };
      if (request.method === "resources/read") return { contents: "not-an-array" };
      if (request.method === "prompts/get") return { messages: null };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.listTools()).rejects.toMatchObject({ code: "protocol-error" });
    await expect(client.listPrompts()).rejects.toMatchObject({ code: "protocol-error" });
    await expect(client.readResource("fixture://readme")).rejects.toMatchObject({ code: "protocol-error" });
    await expect(client.getPrompt("briefing")).rejects.toMatchObject({ code: "protocol-error" });
    await client.close();
  });

  it("rejects malformed resource entries and prompt message entries", async () => {
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05", capabilities: { resources: {}, prompts: {} },
        serverInfo: { name: "malformed-entries", version: "1" },
      };
      if (request.method === "resources/read") return { contents: [{}] };
      if (request.method === "prompts/get") return { messages: [{ content: { type: "text" } }] };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 1024 });
    await client.initialize();
    await expect(client.readResource("fixture://missing-uri")).rejects.toMatchObject({ code: "protocol-error" });
    await expect(client.getPrompt("missing-role")).rejects.toMatchObject({ code: "protocol-error" });
    await client.close();
  });

  it("rejects malformed resource contents and prompt content blocks", async () => {
    const variants = {
      nonstringText: { contents: [{ uri: "fixture://text", text: 42 }] },
      bothTextAndBlob: { contents: [{ uri: "fixture://both", text: "text", blob: "YmxvYg==" }] },
      nonstringBlob: { contents: [{ uri: "fixture://blob", blob: false }] },
    };
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05", capabilities: { resources: {}, prompts: {} },
        serverInfo: { name: "malformed-content", version: "1" },
      };
      if (request.method === "resources/read") {
        const uri = (request.params as { uri: string }).uri;
        if (uri.endsWith("both")) return variants.bothTextAndBlob;
        if (uri.endsWith("blob")) return variants.nonstringBlob;
        return variants.nonstringText;
      }
      if (request.method === "prompts/get") return { messages: [{ role: "user", content: { type: "text" } }] };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 2048 });
    await client.initialize();
    for (const uri of ["fixture://text", "fixture://both", "fixture://blob"]) {
      await expect(client.readResource(uri)).rejects.toMatchObject({ code: "protocol-error" });
    }
    await expect(client.getPrompt("missing-text")).rejects.toMatchObject({ code: "protocol-error" });
    await client.close();
  });

  it("preserves valid image, audio, and embedded-resource prompt content", async () => {
    const messages = [
      { role: "user", content: { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } },
      { role: "assistant", content: { type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" } },
      { role: "assistant", content: { type: "resource", resource: { uri: "fixture://both-valid", text: "text" } } },
    ];
    const { client: transport } = fixture((request) => {
      if (request.method === "initialize") return {
        protocolVersion: "2024-11-05", capabilities: { prompts: {} }, serverInfo: { name: "valid-content", version: "1" },
      };
      if (request.method === "prompts/get") return { messages };
    });
    const client = new DefaultMcpClient(transport, { discovery: true, maxResponseBytes: 2048 });
    await client.initialize();
    await expect(client.getPrompt("media")).resolves.toEqual({ messages });
    await client.close();
  });

  it("rejects an invalid initialization result before sending initialized", async () => {
    const methods: string[] = [];
    const { client: transport } = fixture((request) => {
      methods.push(request.method);
      return [];
    });
    const client = new DefaultMcpClient(transport, { discovery: true });
    await expect(client.initialize()).rejects.toMatchObject({ code: "protocol-error" });
    expect(methods).toEqual(["initialize"]);
    await client.close();
  });

  it("uses its own initialization deadline independently of the ordinary request deadline", async () => {
    // Advance the wall clock on every read so a recomputed remainder is always
    // 1 ms short of the configured deadline (the 24 ms race this test caught).
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1));
    try {
      const { client: transport } = fixture((request) => {
        if (request.method === "initialize") return undefined; // startup never replies
        return {};
      });
      const client = new DefaultMcpClient(transport, { requestTimeoutMs: 10_000, initializationTimeoutMs: 25 });
      await expect(client.initialize()).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("25ms") });
      await client.close();
    } finally {
      clock.mockRestore();
    }
  });
});
