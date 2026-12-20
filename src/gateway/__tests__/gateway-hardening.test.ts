import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { startGatewayServer, type GatewayServerOptions } from "../server.js";
import { PayloadTooLargeError, readRequestBody } from "../upstream-proxy.js";
import { getOrCreateAuditKeyPair, logActivity, verifyGatewayAuditLedger } from "../interceptor.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const originalEnv = new Map<string, string | undefined>();
const TRACKED_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DIRGHA_GATEWAY_TOKEN",
  "DIRGHA_GATEWAY_KEY",
  "DIRGHA_ANTHROPIC_FALLBACK_URLS",
  "DIRGHA_OPENAI_FALLBACK_URLS",
] as const;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-gateway-hardening-"));
  tempDirs.push(dir);
  return dir;
}

async function startUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; hits: () => number }> {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    handler(req, res);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected upstream TCP address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, hits: () => hitCount };
}

async function startGateway(options: GatewayServerOptions): Promise<{ baseUrl: string; server: http.Server }> {
  const server = startGatewayServer({ port: 0, cwd: makeTempDir(), ...options });
  servers.push(server);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected gateway TCP address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

function request(
  url: string,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: options.path ?? "/",
        method: options.method ?? "GET",
        headers: { Connection: "close", ...(options.headers ?? {}) },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(payload);
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { data += chunk; });
    socket.on("end", () => resolve(data));
    socket.on("close", () => resolve(data));
    socket.on("error", (error) => {
      if (data) resolve(data);
      else reject(error);
    });
    setTimeout(() => {
      socket.destroy();
      resolve(data);
    }, 2_000).unref();
  });
}

function jsonCompletion(content: string): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
}

beforeEach(() => {
  for (const name of TRACKED_ENV) originalEnv.set(name, process.env[name]);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DIRGHA_GATEWAY_TOKEN;
  delete process.env.DIRGHA_GATEWAY_KEY;
  delete process.env.DIRGHA_ANTHROPIC_FALLBACK_URLS;
  delete process.env.DIRGHA_OPENAI_FALLBACK_URLS;
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  originalEnv.clear();
});

describe("gateway framing and request validation", () => {
  it("rejects duplicate Content-Length and duplicate Host headers with 400", async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jsonCompletion("unexpected"));
    });
    const { baseUrl } = await startGateway({ openaiBaseUrl: upstream.baseUrl });
    const port = Number(new URL(baseUrl).port);

    const duplicateLength = await rawRequest(
      port,
      [
        "POST /v1/chat/completions HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        "Content-Length: 2",
        "Content-Length: 2",
        "Connection: close",
        "",
        "{}",
      ].join("\r\n"),
    );
    expect(duplicateLength).toMatch(/^HTTP\/1\.1 400 /);

    const duplicateHost = await rawRequest(
      port,
      [
        "GET /health HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Host: attacker.example",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(duplicateHost).toMatch(/^HTTP\/1\.1 400 /);

    const smuggling = await rawRequest(
      port,
      [
        "POST /v1/chat/completions HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        "Content-Length: 2",
        "Transfer-Encoding: chunked",
        "Connection: close",
        "",
        "0",
        "",
        "",
      ].join("\r\n"),
    );
    expect(smuggling).toMatch(/^HTTP\/1\.1 400 /);
    expect(upstream.hits()).toBe(0);
  });

  it("rejects malformed and non-object JSON request bodies", async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jsonCompletion("ok"));
    });
    const { baseUrl } = await startGateway({ openaiBaseUrl: upstream.baseUrl });
    const headers = { "Content-Type": "application/json" };

    expect((await request(baseUrl, { method: "POST", path: "/v1/chat/completions", headers, body: "{bad" })).status).toBe(400);
    expect((await request(baseUrl, { method: "POST", path: "/v1/chat/completions", headers, body: "[]" })).status).toBe(400);
    expect((await request(baseUrl, { method: "POST", path: "/v1/messages", headers, body: "null" })).status).toBe(400);
    expect(upstream.hits()).toBe(0);
  });

  it("enforces the streaming body limit before buffering and decodes split UTF-8", async () => {
    const oversized = new PassThrough() as unknown as http.IncomingMessage;
    (oversized as any).headers = {};
    const rejected = readRequestBody(oversized, 16);
    (oversized as any).write(Buffer.alloc(10, 0x61));
    (oversized as any).write(Buffer.alloc(10, 0x62));
    await expect(rejected).rejects.toBeInstanceOf(PayloadTooLargeError);

    const contentLength = new PassThrough() as unknown as http.IncomingMessage;
    (contentLength as any).headers = { "content-length": "17" };
    await expect(readRequestBody(contentLength, 16)).rejects.toBeInstanceOf(PayloadTooLargeError);

    const split = new PassThrough() as unknown as http.IncomingMessage;
    (split as any).headers = {};
    const decoded = readRequestBody(split, 64);
    const encoded = Buffer.from("héllo 🌍", "utf8");
    (split as any).write(encoded.subarray(0, 2));
    (split as any).write(encoded.subarray(2, 8));
    (split as any).write(encoded.subarray(8));
    (split as any).end();
    await expect(decoded).resolves.toBe("héllo 🌍");
  });
});

describe("gateway authentication, Host, and Origin rules", () => {
  it("rejects conflicting or incorrect gateway credentials and accepts one valid credential", async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jsonCompletion("ok"));
    });
    const { baseUrl } = await startGateway({
      openaiBaseUrl: upstream.baseUrl,
      authToken: "gateway-token",
    });
    process.env.OPENAI_API_KEY = "provider-key";

    const wrong = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer wrong-token" },
      body: "{}",
    });
    expect(wrong.status).toBe(401);

    const conflicting = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer gateway-token", "x-api-key": "different" },
      body: "{}",
    });
    expect(conflicting.status).toBe(401);

    const accepted = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "x-api-key": "gateway-token" },
      body: "{}",
    });
    expect(accepted.status).toBe(200);
    expect(upstream.hits()).toBe(1);
  });

  it("rejects untrusted Host and Origin values and never reflects them in CORS", async () => {
    const { baseUrl } = await startGateway({ allowedHosts: ["gateway.example"] });

    const badHost = await request(baseUrl, { path: "/health", headers: { Host: "attacker.example" } });
    expect(badHost.status).toBe(403);

    const badOrigin = await request(baseUrl, {
      path: "/health",
      headers: { Host: "gateway.example", Origin: "http://localhost.evil.example" },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers["access-control-allow-origin"]).toBeUndefined();

    const nullOrigin = await request(baseUrl, {
      path: "/health",
      headers: { Host: "gateway.example", Origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);

    const allowed = await request(baseUrl, {
      path: "/health",
      headers: { Host: "gateway.example", Origin: "https://trusted.example" },
    });
    expect(allowed.status).toBe(403); // Origin allowlist is separate from Host allowlist.

    const ok = await startGateway({
      allowedHosts: ["gateway.example"],
      allowedOrigins: ["https://trusted.example"],
    });
    const allowedResponse = await request(ok.baseUrl, {
      path: "/health",
      headers: { Host: "gateway.example", Origin: "https://trusted.example" },
    });
    expect(allowedResponse.status).toBe(200);
    expect(allowedResponse.headers["access-control-allow-origin"]).toBe("https://trusted.example");

    const preflight = await request(ok.baseUrl, {
      method: "OPTIONS",
      path: "/v1/messages",
      headers: { Host: "gateway.example", Origin: "https://evil.example" },
    });
    expect(preflight.status).toBe(403);
  });

  it("sets slowloris and idle connection timeouts on the HTTP server", async () => {
    const { server } = await startGateway({});
    expect(server.headersTimeout).toBeGreaterThan(0);
    expect(server.requestTimeout).toBeGreaterThan(server.headersTimeout);
    expect(server.keepAliveTimeout).toBeGreaterThan(0);
    expect(server.maxHeadersCount).toBe(100);
  });
});

describe("gateway upstream SSRF, error, and timeout handling", () => {
  it("rejects unsafe upstream base URLs at startup", () => {
    expect(() => startGatewayServer({ port: 0, cwd: makeTempDir(), openaiBaseUrl: "http://api.example.com" }))
      .toThrow(/https/);
    expect(() => startGatewayServer({ port: 0, cwd: makeTempDir(), openaiBaseUrl: "https://user:pass@api.example.com" }))
      .toThrow(/credentials/);
    expect(() => startGatewayServer({ port: 0, cwd: makeTempDir(), openaiBaseUrl: "https://169.254.169.254" }))
      .toThrow(/private/);
  });

  it("rejects an upstream hostname that resolves to a private address", async () => {
    const { baseUrl } = await startGateway({
      openaiBaseUrl: "https://api.example.com",
      providerMaxAttempts: 1,
      providerRetryBackoffMs: 0,
      upstreamLookup: async () => [{ address: "10.0.0.9", family: 4 }],
    });
    const response = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer client-provider-key", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(response.status).toBe(502);
    expect(JSON.parse(response.body)).toMatchObject({ error: "Upstream Proxy Error" });
  });

  it("sanitizes upstream 429 and 5xx bodies and preserves safe Retry-After", async () => {
    const secret = "sk-ant-1234567890secret";
    const upstream = await startUpstream((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "7" });
        res.end(JSON.stringify({ error: { message: `rate limited for key ${secret}` } }));
      } else {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end(`upstream failure ${secret}`);
      }
    });
    const { baseUrl } = await startGateway({
      openaiBaseUrl: upstream.baseUrl,
      anthropicBaseUrl: upstream.baseUrl,
      providerMaxAttempts: 1,
    });

    const rateLimited = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers["retry-after"]).toBe("7");
    expect(rateLimited.body).not.toContain(secret);
    expect(JSON.parse(rateLimited.body)).toMatchObject({ error: "Upstream Rate Limited" });

    const serverError = await request(baseUrl, {
      method: "POST",
      path: "/v1/messages",
      headers: { "x-api-key": "provider", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(serverError.status).toBe(502);
    expect(serverError.body).not.toContain(secret);
    expect(JSON.parse(serverError.body)).toMatchObject({ error: "Upstream Server Error" });
  });

  it("returns 504 when the upstream times out before sending headers", async () => {
    const upstream = await startUpstream(() => {
      // Never respond.
    });
    const { baseUrl } = await startGateway({
      openaiBaseUrl: upstream.baseUrl,
      upstreamTimeoutMs: 80,
      providerMaxAttempts: 1,
      providerRetryBackoffMs: 0,
    });
    const response = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(response.status).toBe(504);
    expect(JSON.parse(response.body)).toMatchObject({ error: "Upstream Timeout" });
  });

  it("falls back to a secondary provider on 503 and does not retry a 401", async () => {
    const primary = await startUpstream((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const secondary = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jsonCompletion("from-fallback"));
    });
    const { baseUrl } = await startGateway({
      openaiBaseUrl: primary.baseUrl,
      openaiBaseUrls: [primary.baseUrl, secondary.baseUrl],
      providerRetryBackoffMs: 0,
    });
    const response = await request(baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(response.body).toContain("from-fallback");
    expect(primary.hits()).toBe(1);
    expect(secondary.hits()).toBe(1);

    const authFailPrimary = await startUpstream((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const authFailSecondary = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jsonCompletion("should-not-run"));
    });
    const noRetry = await startGateway({
      openaiBaseUrl: authFailPrimary.baseUrl,
      openaiBaseUrls: [authFailPrimary.baseUrl, authFailSecondary.baseUrl],
      providerRetryBackoffMs: 0,
    });
    const rejected = await request(noRetry.baseUrl, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(rejected.status).toBe(502);
    expect(JSON.parse(rejected.body)).toMatchObject({ error: "Upstream Rejected Request" });
    expect(authFailPrimary.hits()).toBe(1);
    expect(authFailSecondary.hits()).toBe(0);
  });

  it("handles concurrent requests without cross-talk", async () => {
    const upstream = await startUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const payload = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(jsonCompletion(payload));
      });
    });
    const { baseUrl } = await startGateway({ openaiBaseUrl: upstream.baseUrl });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_value, index) => request(baseUrl, {
        method: "POST",
        path: "/v1/chat/completions",
        headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: `request-${index}` }] }),
      })),
    );
    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200, 200, 200]);
    const contents = new Set(results.map((result) => JSON.parse(result.body).choices[0].message.content));
    expect(contents.size).toBe(6);
  });

  it("destroys the upstream stream when the client disconnects", async () => {
    let upstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const interval = setInterval(() => {
        res.write(`data: ${JSON.stringify({
          id: "chatcmpl-stream",
          created: 1,
          model: "test",
          choices: [{ index: 0, delta: { content: "chunk" }, finish_reason: null }],
        })}\n\n`);
      }, 15);
      const cleanup = (): void => {
        clearInterval(interval);
        upstreamClosed();
      };
      res.once("close", cleanup);
      res.once("error", cleanup);
    });
    const { baseUrl } = await startGateway({ openaiBaseUrl: upstream.baseUrl });
    const target = new URL(baseUrl);
    await new Promise<void>((resolve, reject) => {
      const clientReq = http.request({
        host: target.hostname,
        port: target.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { Authorization: "Bearer provider", "Content-Type": "application/json" },
        agent: false,
      }, (res) => {
        res.once("data", () => {
          clientReq.destroy();
          resolve();
        });
        res.on("error", () => {});
      });
      clientReq.on("error", (error) => {
        if (!clientReq.destroyed) reject(error);
      });
      clientReq.end(JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }));
    });
    await Promise.race([
      upstreamClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream was not closed")), 2_000)),
    ]);
  });

  it("redacts credentials from the signed audit ledger", async () => {
    const cwd = makeTempDir();
    process.env.ANTHROPIC_API_KEY = "custom-provider-secret-42";
    const record = logActivity(
      {
        tool: "http_request",
        action: "read",
        target: "https://api.example.com?key=sk-ant-1234567890abcdef",
        verdict: "ALLOW",
        reason: "Authorization: Bearer top-secret-token and custom-provider-secret-42",
      },
      cwd,
    );
    expect(record.target).not.toContain("sk-ant-1234567890abcdef");
    expect(record.reason).not.toContain("top-secret-token");
    expect(record.reason).not.toContain("custom-provider-secret-42");
    expect(record.reason).toContain("[REDACTED]");
    const ledger = fs.readFileSync(path.join(cwd, "data", "gateway_audit.jsonl"), "utf8");
    expect(ledger).not.toContain("sk-ant-1234567890abcdef");
    expect(ledger).not.toContain("top-secret-token");
    expect(ledger).not.toContain("custom-provider-secret-42");
    expect(verifyGatewayAuditLedger(path.join(cwd, "data", "gateway_audit.jsonl"), getOrCreateAuditKeyPair(cwd).pubKeyHex))
      .toEqual({ valid: true, entriesVerified: 1 });
  });
});
