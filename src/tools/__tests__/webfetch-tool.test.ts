/**
 * webfetch: the built-in web fetch tool (Hermes parity CL-T1).
 *
 * Runs an isolated loopback HTTP server; the SSRF guard refuses loopback
 * unless DIRGHA_ALLOW_PRIVATE_FETCH=1 is set for the local test.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolContext } from "../registry.js";
import { builtInTools } from "../index.js";
import { webFetchTool } from "../webfetch.js";

function context(): ToolContext {
  return {
    cwd: process.cwd(),
    env: {},
    sessionId: "test",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  };
}

const servers: Server[] = [];

function startServer(handler: (url: string) => { status: number; body?: string; headers?: Record<string, string> }): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const out = handler(req.url ?? "/");
      res.writeHead(out.status, out.headers ?? { "content-type": "text/plain" });
      res.end(out.body ?? "");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

afterEach(async () => {
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

describe("webfetch tool", () => {
  it("is registered in the built-in tool set", () => {
    expect(builtInTools.map((tool) => tool.name)).toContain("webfetch");
    expect(webFetchTool.name).toBe("webfetch");
  });

  it("fetches a public URL body and returns it as text", async () => {
    const base = await startServer(() => ({ status: 200, body: "hello from the web" }));
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const result = await webFetchTool.execute({ url: `${base}/page` }, context());
    expect(result.isError).toBe(false);
    expect(String(result.content)).toBe("hello from the web");
  });

  it("refuses a loopback/private address by default", async () => {
    const base = await startServer(() => ({ status: 200, body: "secret" }));
    const result = await webFetchTool.execute({ url: base }, context());
    expect(result.isError).toBe(true);
    expect(String(result.content)).toMatch(/SSRF|private|loopback/i);
  });

  it("does not follow redirects", async () => {
    const base = await startServer(() => ({ status: 302, headers: { location: "http://example.com" } }));
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const result = await webFetchTool.execute({ url: base }, context());
    expect(result.isError).toBe(true);
    expect(String(result.content)).toMatch(/redirect refused/i);
  });

  it("rejects a non-http scheme and a missing url", async () => {
    const file = await webFetchTool.execute({ url: "file:///etc/passwd" }, context());
    expect(file.isError).toBe(true);
    const missing = await webFetchTool.execute({}, context());
    expect(missing.isError).toBe(true);
  });
});
