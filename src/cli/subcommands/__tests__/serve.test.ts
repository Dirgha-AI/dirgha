/**
 * CLI contract tests for `dirgha serve`: probe, keygen, bench against a
 * loopback vLLM-shaped server, and offline receipt verification (including a
 * tampered receipt failing closed).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveSubcommand } from "../serve.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-serve-cli-"));
  dirs.push(dir);
  return dir;
}

interface RecordedRequest {
  url: string;
  body: unknown;
}

async function startFixtureServer(): Promise<{ url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "Qwen/Qwen3-8B", max_model_len: 8192 }] }));
      return;
    }
    if (req.method === "GET" && url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("vllm:gpu_cache_usage_perc 0.12\nvllm:num_requests_running 1\n");
      return;
    }
    if (req.method === "POST" && url === "/v1/chat/completions") {
      const raw = await readBody(req);
      requests.push({ url, body: JSON.parse(raw) as unknown });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const lines = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}`,
        "data: [DONE]",
      ];
      res.end(`${lines.join("\n\n")}\n\n`);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function writeConfig(dir: string, baseUrl: string, overrides: Record<string, unknown> = {}): string {
  const config = {
    schema: "dirgha.serve.config/v1",
    model: { id: "Qwen/Qwen3-8B" },
    quantisation: "bf16",
    hardware: { gpu: { model: "L4", count: 1, vram_mib: 24576, driver: "550.54.14", cuda: "12.4" } },
    batching: { concurrency: 1, max_num_seqs: 8 },
    kv_cache: {
      gpu_memory_utilization: 0.9,
      max_model_len: 8192,
      block_size: 16,
      kv_cache_dtype: "auto",
      enable_prefix_caching: false,
    },
    workload: {
      prompt: "Say hello in two words.",
      max_output_tokens: 8,
      requests: 2,
      warmup_requests: 0,
    },
    cost: { usd_per_hour: 1.2, basis: "InstaBox GPU-hour, grant credits" },
    server: { base_url: baseUrl },
    ...overrides,
  };
  const path = join(dir, "pins.json");
  writeFileSync(path, JSON.stringify(config, null, 2));
  return path;
}

describe("dirgha serve CLI", () => {
  it("probes, benchmarks, signs and verifies against a loopback vLLM-shaped server", async () => {
    const dir = tempDir();
    const server = await startFixtureServer();
    const configPath = writeConfig(dir, server.url);

    const keygen = await capture(() =>
      serveSubcommand.run(["keygen", "--out", "bench.key.pem", "--json"], { cwd: dir }),
    );
    expect(keygen.code).toBe(0);
    const keyInfo = JSON.parse(keygen.out) as { key_id: string; public_key: string; private_key: string };
    expect(keyInfo.key_id).toMatch(/^ed25519-/);
    expect(readFileSync(keyInfo.public_key, "utf8")).toContain("BEGIN PUBLIC KEY");

    const probe = await capture(() =>
      serveSubcommand.run(["probe", "--base-url", server.url, "--json"], { cwd: dir }),
    );
    expect(probe.code).toBe(0);
    const probeJson = JSON.parse(probe.out) as { reachable: boolean; models: Array<{ id: string; max_model_len?: number }> };
    expect(probeJson.reachable).toBe(true);
    expect(probeJson.models[0]).toMatchObject({ id: "Qwen/Qwen3-8B", max_model_len: 8192 });

    const dryRun = await capture(() =>
      serveSubcommand.run(["bench", "--config", configPath, "--base-url", server.url, "--dry-run", "--json"], { cwd: dir }),
    );
    expect(dryRun.code).toBe(0);
    expect((JSON.parse(dryRun.out) as { dry_run: boolean }).dry_run).toBe(true);
    expect(server.requests).toHaveLength(0);

    const bench = await capture(() =>
      serveSubcommand.run(
        [
          "bench",
          "--config", configPath,
          "--base-url", server.url,
          "--signing-key", keyInfo.private_key,
          "--receipt-out", "receipt.json",
          "--json",
        ],
        { cwd: dir },
      ),
    );
    expect(bench.code).toBe(0);
    const benchJson = JSON.parse(bench.out) as {
      ok: boolean;
      config_digest: string;
      key_id: string;
      summary: { output_tokens_per_second: number; concurrency: number; requests_ok: number };
      metrics: { tokens: { prompt_total: number; completion_total: number }; requests_failed: number };
    };
    expect(benchJson.ok).toBe(true);
    expect(benchJson.config_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(benchJson.key_id).toBe(keyInfo.key_id);
    expect(benchJson.summary.concurrency).toBe(1);
    expect(benchJson.summary.requests_ok).toBe(2);
    expect(benchJson.metrics.tokens.prompt_total).toBe(14);
    expect(benchJson.metrics.tokens.completion_total).toBe(4);
    expect(benchJson.metrics.requests_failed).toBe(0);
    expect(server.requests).toHaveLength(2);
    const sent = server.requests[0]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({
      model: "Qwen/Qwen3-8B",
      max_tokens: 8,
      temperature: 0,
      seed: 42,
      stream: true,
      stream_options: { include_usage: true },
    });

    const receipt = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")) as {
      schema: string;
      kind: string;
      payload: { config_digest: string; hardware: { gpu: { model: string } } };
    };
    expect(receipt.schema).toBe("dirgha.receipt/v1");
    expect(receipt.kind).toBe("serve.benchmark");
    expect(receipt.payload.config_digest).toBe(benchJson.config_digest);
    expect(receipt.payload.hardware.gpu.model).toBe("L4");

    const verify = await capture(() =>
      serveSubcommand.run(["verify", "receipt.json", "--public-key", keyInfo.public_key, "--json"], { cwd: dir }),
    );
    expect(verify.code).toBe(0);
    const verifyJson = JSON.parse(verify.out) as { ok: boolean; kind: string; summary: { model: string } };
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.kind).toBe("serve.benchmark");
    expect(verifyJson.summary.model).toBe("Qwen/Qwen3-8B");

    // Tamper with a measured number: verification fails closed.
    const tampered = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")) as {
      payload: { metrics: { throughput: { output_tokens_per_second: number } } };
    };
    tampered.payload.metrics.throughput.output_tokens_per_second = 99999;
    writeFileSync(join(dir, "tampered.json"), JSON.stringify(tampered, null, 2));
    const badVerify = await capture(() =>
      serveSubcommand.run(["verify", "tampered.json", "--public-key", keyInfo.public_key, "--json"], { cwd: dir }),
    );
    expect(badVerify.code).toBe(1);
    expect((JSON.parse(badVerify.out) as { ok: boolean }).ok).toBe(false);
  });

  it("refuses a model that the server does not serve and a missing config", async () => {
    const dir = tempDir();
    const server = await startFixtureServer();
    const configPath = writeConfig(dir, server.url, { model: { id: "other/Model-7B" } });
    const bench = await capture(() =>
      serveSubcommand.run(
        ["bench", "--config", configPath, "--base-url", server.url, "--dry-run", "--json"],
        { cwd: dir },
      ),
    );
    expect(bench.code).toBe(1);
    expect(bench.out).toContain("is not served");

    const missing = await capture(() => serveSubcommand.run(["bench", "--json"], { cwd: dir }));
    expect(missing.code).toBe(2);
    expect(missing.out).toContain("--config");
  });
});
