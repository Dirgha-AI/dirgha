/**
 * A malformed Host header must be answered with 400, never crash the process
 * (OSS-01). The request is written over a raw socket because fetch/undici
 * rejects or normalises the header before it reaches the server.
 */

import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { api, startTestServer } from "./support.ts";

const MALFORMED_HOST = "[::1]' UNION SELECT '";

function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(request);
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("raw request timed out"));
    });
  });
}

function statusAndBody(response: string): { status: number; body: { error?: { code?: string } } } {
  const [head = "", ...rest] = response.split("\r\n\r\n");
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
  return { status, body: JSON.parse(rest.join("\r\n\r\n")) as { error?: { code?: string } } };
}

describe("malformed Host header", () => {
  it("answers 400 and keeps serving on the test server", async () => {
    const server = await startTestServer();
    const port = Number(new URL(server.baseUrl).port);
    try {
      const response = await rawRequest(
        port,
        `GET /api/health HTTP/1.1\r\nHost: ${MALFORMED_HOST}\r\nConnection: close\r\n\r\n`,
      );
      const { status, body } = statusAndBody(response);
      assert.equal(status, 400);
      assert.equal(body.error?.code, "invalid_request");

      const health = await api<Record<string, unknown>>(server.baseUrl, "GET", "/api/health");
      assert.equal(health.status, 200);
    } finally {
      await server.close();
    }
  });

  it("answers 400 and keeps serving on the real server entrypoint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-host-"));
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const base = loadConfig({} as NodeJS.ProcessEnv);
    const config: AppConfig = { ...base, host: "127.0.0.1", port, dbPath: join(dir, "test.sqlite") };
    const running = await startServer(config);
    try {
      const response = await rawRequest(
        port,
        `GET /api/health HTTP/1.1\r\nHost: ${MALFORMED_HOST}\r\nConnection: close\r\n\r\n`,
      );
      const { status, body } = statusAndBody(response);
      assert.equal(status, 400);
      assert.equal(body.error?.code, "invalid_request");

      const health = await api<Record<string, unknown>>(running.url, "GET", "/api/health");
      assert.equal(health.status, 200);
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
