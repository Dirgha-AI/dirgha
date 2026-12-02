/**
 * T-73 (handoff): the MCP HTTP transport must dial a pinned address, refuse
 * redirects, and treat loopback as a single named policy rather than an inline
 * string list. `0.0.0.0` is a bind address, not a destination.
 *
 * The network cases inject both a resolver and a connector; the end-to-end case
 * uses the real connector against a local loopback server. Nothing here reaches
 * a metadata service or third-party host.
 */
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { classifyLocalMcpTarget, HttpTransport } from "../transport.js";
import type { ConnectorRequest, StreamConnectorFn } from "../../utils/safe-fetch.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function sseConnector(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: ConnectorRequest[] = [];
  const streamConnector: StreamConnectorFn = async (req) => {
    calls.push(req);
    return { status, headers, stream: Readable.from([Buffer.from(body)]) };
  };
  return { streamConnector, calls };
}

describe("classifyLocalMcpTarget", () => {
  it("treats loopback as local and everything else as not", () => {
    expect(classifyLocalMcpTarget("http://127.0.0.1:3010/mcp")).toBe(true);
    expect(classifyLocalMcpTarget("http://127.0.0.53/mcp")).toBe(true);
    expect(classifyLocalMcpTarget("http://localhost:3010/mcp")).toBe(true);
    expect(classifyLocalMcpTarget("http://[::1]:3010/mcp")).toBe(true);
    expect(classifyLocalMcpTarget("http://10.0.0.5/mcp")).toBe(false);
    expect(classifyLocalMcpTarget("http://169.254.169.254/mcp")).toBe(false);
    // 0.0.0.0 is a bind address, never a destination.
    expect(classifyLocalMcpTarget("http://0.0.0.0:3010/mcp")).toBe(false);
  });
});

describe("HttpTransport - SSRF (T-73)", () => {
  it("allows a loopback MCP target and dials the pinned address", async () => {
    const { streamConnector, calls } = sseConnector(
      200,
      'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n',
      { "content-type": "text/event-stream" },
    );
    const transport = new HttpTransport({ url: "http://127.0.0.1:9999/mcp", streamConnector });
    const seen: unknown[] = [];
    transport.onMessage((message) => seen.push(message));

    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });

    expect(seen).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    expect(calls[0].address).toEqual({ address: "127.0.0.1", family: 4 });
  });

  it("refuses a non-loopback private target by default", async () => {
    const { streamConnector, calls } = sseConnector(200, "{}");
    const transport = new HttpTransport({ url: "http://10.0.0.5/mcp", streamConnector });
    await expect(transport.send({ jsonrpc: "2.0", id: 1 })).rejects.toThrow(/SSRF|refus/i);
    expect(calls).toHaveLength(0);
  });

  it("allows a non-loopback private target only via the explicit policy", async () => {
    const { streamConnector, calls } = sseConnector(
      200,
      'data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n',
      { "content-type": "text/event-stream" },
    );
    const transport = new HttpTransport({
      url: "http://10.0.0.5/mcp",
      allowPrivate: true,
      streamConnector,
    });
    await transport.send({ jsonrpc: "2.0", id: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].address).toEqual({ address: "10.0.0.5", family: 4 });
  });

  it("refuses the cloud metadata address", async () => {
    const { streamConnector, calls } = sseConnector(200, "{}");
    const transport = new HttpTransport({
      url: "http://169.254.169.254/latest/meta-data/",
      streamConnector,
    });
    await expect(transport.send({ jsonrpc: "2.0", id: 1 })).rejects.toThrow(/SSRF|refus/i);
    expect(calls).toHaveLength(0);
  });

  it("refuses a redirect to loopback and does not forward the session", async () => {
    const { streamConnector, calls } = sseConnector(302, "", { location: "http://127.0.0.1/mcp" });
    const transport = new HttpTransport({
      url: "https://mcp.example.com/mcp",
      bearerToken: "secret-token",
      lookupFn: publicLookup,
      streamConnector,
    });
    await expect(transport.send({ jsonrpc: "2.0", id: 1 })).rejects.toThrow(/refused redirect/);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.Authorization).toBe("Bearer secret-token");
  });

  it("refuses a DNS answer that rebinds public to private", async () => {
    const { streamConnector, calls } = sseConnector(200, "{}");
    const transport = new HttpTransport({
      url: "https://rebind.example.com/mcp",
      lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
      streamConnector,
    });
    await expect(transport.send({ jsonrpc: "2.0", id: 1 })).rejects.toThrow(/SSRF|refus/i);
    expect(calls).toHaveLength(0);
  });

  it("dials a real loopback MCP server through the default connector", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const transport = new HttpTransport({ url: `http://127.0.0.1:${port}/mcp` });
      const seen: unknown[] = [];
      transport.onMessage((message) => seen.push(message));
      await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      expect(seen).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
