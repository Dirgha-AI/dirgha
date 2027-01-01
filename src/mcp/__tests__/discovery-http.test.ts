/* Licensed under the Apache License, Version 2.0. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpClient, MCP_DISCOVERY_MAX_BYTES } from "../client.js";

const servers = new Set<Server>();

async function fixture(
  handler: (request: IncomingMessage, response: ServerResponse, payload: string) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handler(request, response, Buffer.concat(chunks).toString("utf8")));
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no fixture address");
  return `http://127.0.0.1:${address.port}/mcp`;
}

function client(url: string, timeoutMs = 2_000): ReturnType<typeof createMcpClient> {
  return createMcpClient({ url, timeoutMs }, { discovery: true });
}

function result(id: number, value: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: value });
}

const initializeResult = {
  protocolVersion: "2024-11-05",
  capabilities: { tools: {}, resources: {}, prompts: {} },
  serverInfo: { name: "http-fixture", version: "1" },
};

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.clear();
});

describe("MCP discovery over real loopback HTTP", () => {
  it("accepts 202 notification acknowledgement and preserves request order", async () => {
    const methods: string[] = [];
    const url = await fixture((_request, response, payload) => {
      const body = JSON.parse(payload) as { id?: number; method: string };
      methods.push(body.method);
      if (body.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(result(body.id, body.method === "initialize"
        ? initializeResult
        : body.method === "tools/list"
          ? { tools: [] }
          : { contents: [{ uri: "fixture://readme", text: "real HTTP contents" }] }));
    });
    const transport = client(url);
    try {
      await transport.initialize();
      await expect(transport.listTools()).resolves.toEqual([]);
      await expect(transport.readResource("fixture://readme")).resolves.toEqual([
        { uri: "fixture://readme", text: "real HTTP contents" },
      ]);
      expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "resources/read"]);
    } finally {
      await transport.close();
    }
  });

  it("keeps an open discovery SSE alive only until its own response arrives", async () => {
    const url = await fixture((_request, response, payload) => {
      const body = JSON.parse(payload) as { id?: number; method: string };
      if (body.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      const value = body.method === "initialize" ? initializeResult : { tools: [] };
      response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
      response.write(`event: message\ndata: ${result(body.id === 1 ? 0 : 999, value)}\n\n`);
      response.write(`event: message\ndata: ${result(body.id, value)}\n\n`);
      response.write(": keepalive\n\n");
      // Deliberately leave the stream open. The correlated response should
      // close it without treating an earlier notification or id as its own.
    });
    const transport = client(url, 2_000);
    try {
      await transport.initialize();
      await expect(transport.listTools()).resolves.toEqual([]);
    } finally {
      await transport.close();
    }
  });

  it("refuses an oversized SSE tail even when its valid response arrived first", async () => {
    const url = await fixture((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${result(1, initializeResult)}\n\ndata: ${"x".repeat(MCP_DISCOVERY_MAX_BYTES + 1024)}\n\n`);
    });
    const transport = client(url);
    try {
      await expect(transport.initialize()).rejects.toMatchObject({
        name: "McpError", code: "discovery-output-limit",
      });
    } finally {
      await transport.close();
    }
  });

  it("rejects pre-parse oversized JSON once, without exposing its body", async () => {
    let attempts = 0;
    const url = await fixture((_request, response) => {
      attempts += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("x".repeat(MCP_DISCOVERY_MAX_BYTES + 1024));
    });
    const transport = client(url);
    try {
      await expect(transport.initialize()).rejects.toMatchObject({
        name: "McpError", code: "discovery-output-limit",
      });
      expect(attempts).toBe(1);
    } finally {
      await transport.close();
    }
  });

  it("rejects an oversized SSE stream before parsing or forwarding a payload", async () => {
    const url = await fixture((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: {"payload":"${"x".repeat(MCP_DISCOVERY_MAX_BYTES + 1024)}"}\n\n`);
    });
    const transport = client(url);
    try {
      await expect(transport.initialize()).rejects.toMatchObject({
        name: "McpError", code: "discovery-output-limit",
      });
    } finally {
      await transport.close();
    }
  });

  it("times out a stream that stays below its byte cap and closes it", async () => {
    const url = await fixture((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": keepalive\n\n");
    });
    const transport = client(url, 250);
    try {
      await expect(transport.initialize()).rejects.toMatchObject({
        name: "McpError", code: "timeout",
      });
    } finally {
      await transport.close();
    }
  });

  it("rejects malformed SSE discovery JSON as a protocol error", async () => {
    const url = await fixture((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: {not-json}\n\n");
    });
    const transport = client(url, 5_000);
    try {
      await expect(transport.initialize()).rejects.toMatchObject({
        name: "McpError", code: "protocol-error", message: "MCP server returned malformed SSE JSON",
      });
    } finally {
      await transport.close();
    }
  });

  it("bounds remote failure diagnostics instead of reflecting server text", async () => {
    const url = await fixture((_request, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("server-controlled-diagnostic".repeat(100));
    });
    const transport = client(url);
    try {
      const error = await transport.initialize().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: "McpError", code: "transport-error" });
      expect(String(error)).not.toContain("server-controlled-diagnostic");
    } finally {
      await transport.close();
    }
  });
});
