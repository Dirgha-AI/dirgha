import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import { startGatewayServer } from "../server.js";
import type { BudgetPolicy } from "../observability/budget.js";

const servers: http.Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-gw-obs-int-"));
  tempDirs.push(dir);
  return dir;
}

async function startTestGateway(options: Parameters<typeof startGatewayServer>[0]): Promise<string> {
  const server = startGatewayServer(options);
  servers.push(server);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return `http://127.0.0.1:${address.port}`;
}

function request(
  url: string,
  method: "GET" | "POST",
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: options.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const DENY_POLICY: BudgetPolicy = {
  tenants: { good: { requests: 100, windowMs: 60_000 } },
  unknownTenant: "deny",
};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("gateway observability integration", () => {
  it("exposes a redacted /metrics endpoint on loopback", async () => {
    const url = await startTestGateway({ port: 0, cwd: makeTempDir(), budgets: DENY_POLICY });
    const res = await request(`${url}/metrics`, "GET");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    // Budget gauges are wired into the exposition even with no traffic yet;
    // request/error metrics only appear after proxied requests are recorded.
    expect(res.body).toContain("# TYPE dirgha_gateway_tenant_requests_used gauge");
    expect(res.body).toContain("dirgha_gateway_tenant_requests_used");
    // Redacted: no credential material, no prompts, no header names.
    expect(res.body).not.toMatch(/authorization|api[_-]?key|Bearer|sk-ant-|x-api-key/i);
  });

  it("rejects an unconfigured tenant with 429 + Retry-After before any upstream work", async () => {
    // Upstream is unreachable, but the budget denial happens first.
    const url = await startTestGateway({
      port: 0,
      cwd: makeTempDir(),
      budgets: DENY_POLICY,
      anthropicBaseUrl: "https://127.0.0.1:9",
    });
    const res = await request(`${url}/v1/messages`, "POST", {
      headers: { "content-type": "application/json", "x-dirgha-tenant": "evil" },
      body: JSON.stringify({ model: "claude-3-5-haiku-latest", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
    expect(res.headers["x-request-id"]).toMatch(/^[a-f0-9]{32}$/);
  });

  it("echoes a request id and the tenant on the health endpoint", async () => {
    const url = await startTestGateway({ port: 0, cwd: makeTempDir() });
    const res = await request(`${url}/health`, "GET", {
      headers: { "x-dirgha-tenant": "acme", "x-request-id": "DEADBEEF" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBe("deadbeef");
    expect(JSON.parse(res.body).tenant).toBe("acme");
  });
});