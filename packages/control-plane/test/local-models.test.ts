/**
 * Local model discovery.
 *
 * Each provider is a real local HTTP server (or a deliberately dead port), so
 * the parallel probe, the per-provider deadline and the response shape are all
 * exercised over real sockets.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";
import { extractModels } from "../src/local/models.ts";

interface ProbeResponse {
  probedMs: number;
  providers: Array<{
    id: string;
    url: string;
    reachable: boolean;
    error?: string;
    models: Array<{ id: string; name?: string }>;
  }>;
}

async function startJsonServer(routes: Record<string, { status?: number; body: unknown }>): Promise<{
  baseUrl: string;
  close(): Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const route = routes[path];
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const payload = JSON.stringify(route.body);
    res.writeHead(route.status ?? 200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Accepts the connection and never answers, to prove the deadline holds. */
async function startSlowServer(): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server: Server = createServer(() => {
    // intentionally silent
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Reserve then release an ephemeral port so fetch sees a real ECONNREFUSED. */
async function deadPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("local model discovery", () => {
  it("returns fast and clean when nothing is listening", async () => {
    // Ports 1-3 are Fetch-spec "bad ports": undici rejects them before opening
    // a socket, producing `network_error` rather than a genuine connection
    // refusal. Real, freshly released ephemeral ports exercise the real path.
    const dead = [await deadPort(), await deadPort(), await deadPort()];
    const server = await startTestServer({
      localModels: {
        targets: [
          { id: "ollama", baseUrl: `http://127.0.0.1:${dead[0]}` },
          { id: "llama-server", baseUrl: `http://127.0.0.1:${dead[1]}` },
          { id: "vllm", baseUrl: `http://127.0.0.1:${dead[2]}` },
        ],
        timeoutMs: 250,
      },
    });

    const startedAt = Date.now();
    const result = await api<ProbeResponse>(server.baseUrl, "GET", "/api/v1/local/models");
    const elapsed = Date.now() - startedAt;

    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.providers.length, 3);
    for (const provider of result.body.providers) {
      assert.equal(provider.reachable, false);
      assert.deepEqual(provider.models, []);
      assert.equal(provider.error, "connection_refused", `${provider.url} should refuse the connection`);
    }
    // Wall clock measures the machine, not the code: with a vite build in the
    // next terminal this run took 1989ms while every probe still came in inside
    // its 250ms budget. What the test owes is "a dead provider cannot stall the
    // call", so bound the server's own probe work and keep only a hang ceiling
    // on the round trip.
    assert.ok(elapsed < 6_000, `the whole call took ${elapsed}ms, which reads as a hang`);
    assert.ok(result.body.probedMs < 1_500, `the probes took ${result.body.probedMs}ms on a 250ms budget each`);
    assert.ok(result.body.probedMs <= elapsed + 5, "probedMs measures the probe itself");

    await server.close();
  });

  it("discovers an Ollama server and a vLLM server with their real model ids", async () => {
    const ollama = await startJsonServer({
      "/api/tags": {
        body: {
          models: [
            { name: "llama3.2:3b", model: "llama3.2:3b", size: 2019393189 },
            { name: "qwen2.5-coder:7b", model: "qwen2.5-coder:7b" },
          ],
        },
      },
    });
    const vllm = await startJsonServer({
      "/v1/models": { body: { object: "list", data: [{ id: "meta-llama/Llama-3.1-8B-Instruct" }] } },
    });
    const server = await startTestServer({
      localModels: {
        targets: [
          { id: "ollama", baseUrl: ollama.baseUrl },
          { id: "vllm", baseUrl: vllm.baseUrl },
        ],
        timeoutMs: 250,
      },
    });

    const result = await api<ProbeResponse>(server.baseUrl, "GET", "/api/v1/local/models");
    assert.equal(result.status, 200);

    const [ollamaProbe, vllmProbe] = result.body.providers;
    assert.equal(ollamaProbe?.id, "ollama");
    assert.equal(ollamaProbe?.reachable, true);
    assert.deepEqual(
      ollamaProbe?.models.map((model) => model.id),
      ["llama3.2:3b", "qwen2.5-coder:7b"],
    );
    assert.equal(ollamaProbe?.error, undefined);

    assert.equal(vllmProbe?.id, "vllm");
    assert.equal(vllmProbe?.reachable, true);
    assert.deepEqual(vllmProbe?.models.map((model) => model.id), ["meta-llama/Llama-3.1-8B-Instruct"]);

    await server.close();
    await ollama.close();
    await vllm.close();
  });

  it("falls back to /props for a llama-server that does not answer /v1/models", async () => {
    const llama = await startJsonServer({
      "/v1/models": { status: 404, body: { error: "not found" } },
      "/props": {
        body: {
          model_path: "/models/qwen2.5-7b-instruct-q4_k_m.gguf",
          default_generation_settings: { model: "qwen2.5-7b-instruct" },
        },
      },
    });
    const server = await startTestServer({
      localModels: {
        targets: [
          { id: "llama-server", baseUrl: llama.baseUrl },
          { id: "vllm", baseUrl: "http://127.0.0.1:3" },
        ],
        timeoutMs: 250,
      },
    });

    const result = await api<ProbeResponse>(server.baseUrl, "GET", "/api/v1/local/models");
    const llamaProbe = result.body.providers[0];
    assert.equal(llamaProbe?.reachable, true);
    const ids = llamaProbe?.models.map((model) => model.id) ?? [];
    assert.ok(ids.includes("qwen2.5-7b-instruct-q4_k_m.gguf"), `expected the model file, got ${JSON.stringify(ids)}`);
    assert.ok(ids.includes("qwen2.5-7b-instruct"), `expected the settings model, got ${JSON.stringify(ids)}`);

    await server.close();
    await llama.close();
  });

  it("trips the timeout on a server that never answers, without stalling the response", async () => {
    const slow = await startSlowServer();
    const healthy = await startJsonServer({ "/api/tags": { body: { models: [{ name: "llama3.2:1b" }] } } });
    const server = await startTestServer({
      localModels: {
        targets: [
          { id: "ollama", baseUrl: healthy.baseUrl },
          { id: "vllm", baseUrl: slow.baseUrl },
        ],
        timeoutMs: 250,
      },
    });

    const startedAt = Date.now();
    const result = await api<ProbeResponse>(server.baseUrl, "GET", "/api/v1/local/models");
    const elapsed = Date.now() - startedAt;

    assert.equal(result.status, 200);
    const [healthyProbe, slowProbe] = result.body.providers;
    assert.equal(healthyProbe?.reachable, true, "the fast provider is still discovered");
    assert.equal(slowProbe?.reachable, false);
    assert.equal(slowProbe?.error, "timeout");
    assert.deepEqual(slowProbe?.models, []);
    assert.ok(elapsed < 1500, `a hung provider held the response for ${elapsed}ms`);

    await server.close();
    await healthy.close();
    await slow.close();
  });

  it("extracts ids from each supported body shape and ignores anything else", () => {
    assert.deepEqual(extractModels({ models: [{ model: "a:1b" }] }), [{ id: "a:1b" }]);
    assert.deepEqual(extractModels({ data: [{ id: "org/b" }] }), [{ id: "org/b" }]);
    assert.deepEqual(extractModels({ model_path: "/m/c.gguf" }), [{ id: "c.gguf" }]);
    assert.deepEqual(extractModels({ unrelated: true }), []);
    assert.deepEqual(extractModels("not json"), []);
  });
});
