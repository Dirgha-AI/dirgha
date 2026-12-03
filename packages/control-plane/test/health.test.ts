/**
 * Health endpoint: a fixed, secret-free body plus a false answer when the
 * database handle is unusable. The 503 case runs against a stub repository so
 * the degraded path is exercised without closing a real database twice.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import type { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { createApp } from "../src/app.ts";
import { api, startTestServer } from "./support.ts";

const HEALTH_KEYS = ["checks", "service", "status", "time", "version"];

describe("health", () => {
  it("reports service health without exposing configuration values", async () => {
    const server = await startTestServer({
      masterKey: "master-key-value-that-must-not-leak",
      resend: { apiKey: "re_secret_key", apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
      contact: {
        webhookUrl: "http://127.0.0.1:9/hooks/secret-hook-token",
        webhookSecret: "whsec_secret_value",
        timeoutMs: 1000,
      },
    });

    const result = await api<Record<string, unknown>>(server.baseUrl, "GET", "/api/health");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.status, "ok");
    assert.equal(result.body.service, "dirgha-control-plane");
    assert.equal(result.body.version, "0.1.0");
    assert.ok(Date.parse(String(result.body.time)) > 0);
    assert.deepEqual(result.body.checks, { database: "ok" });
    assert.deepEqual(Object.keys(result.body).sort(), HEALTH_KEYS);

    const serialized = JSON.stringify(result.body);
    for (const secret of [
      "master-key-value-that-must-not-leak",
      "re_secret_key",
      "secret-hook-token",
      "whsec_secret_value",
      server.config.dbPath,
    ]) {
      assert.ok(!serialized.includes(secret), `health must not echo ${secret}`);
    }

    // The legacy probe keeps working and answers the same shape.
    const legacy = await api<Record<string, unknown>>(server.baseUrl, "GET", "/api/v1/health");
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.status, "ok");

    await server.close();
  });

  it("answers 503 degraded when the database is unusable", async () => {
    const config = { ...loadConfig({} as NodeJS.ProcessEnv), staticDir: null };
    const broken = {
      db: {
        prepare() {
          throw new Error("database is not open");
        },
      },
    } as unknown as Repository;
    const app = createApp({ config, repo: broken, events: new EventBus() });
    const http: Server = createServer((req, res) => {
      void app.handle(req, res);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const result = await api<Record<string, unknown>>(baseUrl, "GET", "/api/health");
    assert.equal(result.status, 503);
    assert.equal(result.body.status, "degraded");
    assert.deepEqual(result.body.checks, { database: "unavailable" });
    const serialized = JSON.stringify(result.body);
    assert.ok(!serialized.includes("database is not open"), "the failure detail is not exposed");
    assert.deepEqual(Object.keys(result.body).sort(), HEALTH_KEYS);

    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
});
