/**
 * `dirgha serve` — local vLLM serving benchmark with signed receipts.
 *
 * Verbs:
 *   dirgha serve probe [--base-url <url>] [--api-key <k>] [--json]
 *   dirgha serve bench --config <pins.json> --signing-key <file>
 *                      [--key-id <id>] [--receipt-out <file>]
 *                      [--base-url <url>] [--api-key <k>] [--dry-run] [--json]
 *   dirgha serve keygen --out <file> [--json]
 *   dirgha serve verify <receipt.json> --public-key <file> [--json]
 *
 * `bench` pins hardware, quantisation, batch/concurrency and KV-cache config
 * from the config file, runs a closed-loop concurrency benchmark against the
 * vLLM server, and returns a signed `dirgha.receipt/v1` artifact (kind
 * `serve.benchmark`). `verify` re-checks the signature and the config/pin
 * digests offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { deriveKeyId } from "../../receipts/canonical.js";
import {
  buildServingBenchmarkPayload,
  probeVllmServer,
  resolveServingBaseUrl,
  runServingBenchmark,
  servingConfigDigest,
  signServingBenchmarkReceipt,
  summarizeServingBenchmark,
  validateServingConfig,
  verifyServingBenchmarkReceipt,
  type ServingBenchmarkSummary,
} from "../../serving/index.js";

const HELP = `Usage: dirgha serve <command> [options]

Local vLLM serving: adapter probe, pinned throughput/cost benchmark and
offline-verifiable dirgha.receipt/v1 artifacts (kind serve.benchmark).

Commands:
  probe [--base-url <url>] [--api-key <key>] [--json]
      Probe a vLLM server (/v1/models, optional /metrics) and list the
      served models and their max_model_len.

  bench --config <pins.json> --signing-key <file> [--key-id <id>]
        [--receipt-out <file>] [--base-url <url>] [--api-key <key>]
        [--dry-run] [--json]
      Validate the pin file, probe the server, run the workload at the pinned
      concurrency, and sign the measured tokens/s, latency and $/M tokens
      into a dirgha.receipt/v1 artifact. --dry-run validates and probes only.

  keygen --out <file> [--json]
      Write an Ed25519 signing key (0600) and its public key (<name>.pub.pem)
      with a derived key id.

  verify <receipt.json> --public-key <file> [--json]
      Verify a serve.benchmark receipt offline: signature, config_digest and
      every mirrored pin (hardware, quantisation, batching, KV-cache, cost).

The pin file is a dirgha.serve.config/v1 JSON document:
  schema, model{id}, quantisation, hardware{gpu{model,count,vram_mib}},
  batching{concurrency,max_num_seqs}, kv_cache{gpu_memory_utilization,
  max_model_len,block_size,kv_cache_dtype}, workload{prompt,max_output_tokens,
  requests}, cost{usd_per_hour,basis}  (see docs/serving-benchmark.md).

Exit codes: 0 ok / verified · 1 unreachable or invalid receipt · 2 usage error
`;

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function emitJson(payload: Record<string, unknown>): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

function usageError(message: string): number {
  stdout.write(`${message}\n`);
  return 2;
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function publicKeyPathFor(privatePath: string): string {
  return privatePath.endsWith(".pem")
    ? `${privatePath.slice(0, -".pem".length)}.pub.pem`
    : `${privatePath}.pub.pem`;
}

function formatSummary(summary: ServingBenchmarkSummary): string {
  const gpu = summary.hardware.gpu;
  const kv = summary.kv_cache;
  const ttft = summary.ttft_p50_ms === null ? "n/a" : `${summary.ttft_p50_ms} ms`;
  const p95 = summary.latency_p95_ms === null ? "n/a" : `${summary.latency_p95_ms} ms`;
  const usd = summary.usd_per_million_output_tokens === null
    ? "n/a"
    : `$${summary.usd_per_million_output_tokens}/M output tokens`;
  return [
    `serving benchmark complete`,
    `  model        ${summary.model} (${summary.quantisation}) on ${gpu.model} x${gpu.count}, ${gpu.vram_mib} MiB`,
    `  concurrency  ${summary.concurrency} (max_num_seqs ${summary.max_num_seqs})`,
    `  kv_cache     gpu_memory_utilization ${kv.gpu_memory_utilization}, max_model_len ${kv.max_model_len}, block_size ${kv.block_size}, dtype ${kv.kv_cache_dtype}, prefix_caching ${kv.enable_prefix_caching ? "on" : "off"}`,
    `  throughput   ${summary.output_tokens_per_second} output tok/s · ${summary.total_tokens_per_second} total tok/s · ${summary.requests_per_second} req/s`,
    `  latency      p95 ${p95} · ttft p50 ${ttft}`,
    `  cost         ${usd}`,
    `  requests     ${summary.requests_ok} ok / ${summary.requests_failed} failed`,
  ].join("\n");
}

async function runProbe(flags: Record<string, string | boolean>, asJson: boolean): Promise<number> {
  const baseUrl = flagString(flags, "base-url") ?? process.env.VLLM_BASE_URL ?? process.env.VLLM_URL ?? "http://127.0.0.1:8000";
  const apiKey = flagString(flags, "api-key") ?? process.env.VLLM_API_KEY;
  const probe = await probeVllmServer(baseUrl, {
    ...(apiKey ? { apiKey } : {}),
  });
  if (asJson) {
    emitJson({ ok: probe.reachable, verb: "serve probe", ...probe });
  } else if (!probe.reachable) {
    stdout.write(`vLLM unreachable at ${probe.endpoint}: ${probe.error ?? "no response"}\n`);
  } else {
    stdout.write(`vLLM reachable at ${probe.endpoint}\n`);
    for (const model of probe.models) {
      const maxLen = model.max_model_len !== undefined ? `  max_model_len=${model.max_model_len}` : "";
      stdout.write(`  - ${model.id}${maxLen}\n`);
    }
    const metricKeys = Object.keys(probe.metrics);
    if (metricKeys.length > 0) {
      stdout.write(`  metrics: ${metricKeys.slice(0, 6).join(", ")}\n`);
    }
  }
  return probe.reachable ? 0 : 1;
}

async function runBench(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
  asJson: boolean,
): Promise<number> {
  const configPath = flagString(flags, "config");
  if (!configPath) {
    return usageError("dirgha serve bench: --config <pins.json> is required");
  }
  let raw: unknown;
  try {
    raw = readJsonFile(resolve(ctx.cwd, configPath));
  } catch (error) {
    return usageError(`dirgha serve bench: cannot read config: ${(error as Error).message}`);
  }
  const validation = validateServingConfig(raw);
  if (!validation.valid || !validation.config) {
    stdout.write(`invalid serving config:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}\n`);
    return 2;
  }
  const config = validation.config;
  const configDigest = servingConfigDigest(config);
  const endpoint = resolveServingBaseUrl(config, flagString(flags, "base-url"));
  const apiKey = flagString(flags, "api-key") ?? process.env.VLLM_API_KEY;

  const probe = await probeVllmServer(endpoint, {
    ...(apiKey ? { apiKey } : {}),
  });
  if (!probe.reachable) {
    stdout.write(`vLLM unreachable at ${endpoint}: ${probe.error ?? "no response"}\n`);
    return 1;
  }
  const served = probe.models.find((m) => m.id === config.model.id);
  if (!served) {
    stdout.write(
      `model ${config.model.id} is not served at ${endpoint}; served: ${probe.models.map((m) => m.id).join(", ") || "(none)"}\n`,
    );
    return 1;
  }
  if (
    served.max_model_len !== undefined &&
    config.kv_cache.max_model_len > served.max_model_len
  ) {
    stdout.write(
      `kv_cache.max_model_len ${config.kv_cache.max_model_len} exceeds the served limit ${served.max_model_len} for ${served.id}\n`,
    );
    return 1;
  }

  if (flags["dry-run"] === true) {
    const plan = {
      ok: true,
      verb: "serve bench",
      dry_run: true,
      endpoint,
      config_digest: configDigest,
      config,
      probe,
      plan: {
        warmup_requests: config.workload.warmup_requests,
        requests: config.workload.requests,
        concurrency: config.batching.concurrency,
        max_output_tokens: config.workload.max_output_tokens,
      },
    };
    if (asJson) emitJson(plan);
    else {
      stdout.write(`serving benchmark plan (dry run)\n${JSON.stringify(plan.plan, null, 2)}\n`);
      stdout.write(`  endpoint     ${endpoint}\n  model        ${config.model.id} (${config.quantisation})\n  config       ${configDigest}\n`);
    }
    return 0;
  }

  const signingKeyPath = flagString(flags, "signing-key");
  if (!signingKeyPath) {
    return usageError("dirgha serve bench: --signing-key <pem> is required (use `dirgha serve keygen --out <file>`)");
  }
  let signingKeyPem: string;
  try {
    signingKeyPem = readFileSync(resolve(ctx.cwd, signingKeyPath), "utf8");
  } catch (error) {
    return usageError(`dirgha serve bench: cannot read signing key: ${(error as Error).message}`);
  }
  const keyId = flagString(flags, "key-id") ?? deriveKeyId(signingKeyPem);

  const startedAt = new Date().toISOString();
  const result = await runServingBenchmark({
    config,
    baseUrl: endpoint,
    ...(apiKey ? { apiKey } : {}),
  });
  const endedAt = new Date().toISOString();

  const payload = buildServingBenchmarkPayload({
    config,
    endpoint,
    probe,
    metrics: result.metrics,
    startedAt,
    endedAt,
  });
  const receipt = signServingBenchmarkReceipt(payload, {
    privateKey: signingKeyPem,
    keyId,
  });
  const summary = summarizeServingBenchmark(payload);

  const receiptOut = flagString(flags, "receipt-out");
  if (receiptOut) {
    const path = resolve(ctx.cwd, receiptOut);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  if (asJson) {
    emitJson({
      ok: result.metrics.requests_failed === 0,
      verb: "serve bench",
      endpoint,
      config_digest: configDigest,
      key_id: keyId,
      receipt_path: receiptOut ? resolve(ctx.cwd, receiptOut) : null,
      summary,
      metrics: result.metrics,
      ...(receiptOut ? {} : { receipt }),
    });
  } else {
    stdout.write(`${formatSummary(summary!)}\n`);
    stdout.write(`  config       ${configDigest}\n  key          ${keyId}\n`);
    if (receiptOut) stdout.write(`  receipt      ${resolve(ctx.cwd, receiptOut)}\n`);
    else stdout.write(`  receipt      (not written; pass --receipt-out <file>)\n`);
  }
  return result.metrics.requests_failed === 0 ? 0 : 1;
}

function runKeygen(flags: Record<string, string | boolean>, ctx: SubcommandCtx, asJson: boolean): number {
  const out = flagString(flags, "out");
  if (!out) return usageError("dirgha serve keygen: --out <file> is required");
  const privatePath = resolve(ctx.cwd, out);
  const publicPath = publicKeyPathFor(privatePath);
  const keys = generateEd25519Keypair();
  mkdirSync(dirname(privatePath), { recursive: true });
  writeFileSync(privatePath, keys.privateKeyPem);
  chmodSync(privatePath, 0o600);
  writeFileSync(publicPath, keys.publicKeyPem);
  const keyId = deriveKeyId(keys.privateKeyPem);
  if (asJson) {
    emitJson({ ok: true, verb: "serve keygen", private_key: privatePath, public_key: publicPath, key_id: keyId });
  } else {
    stdout.write(`serving signing key created\n  private  ${privatePath} (0600)\n  public   ${publicPath}\n  key_id   ${keyId}\n`);
  }
  return 0;
}

function runVerify(argv: string[], flags: Record<string, string | boolean>, ctx: SubcommandCtx, asJson: boolean): number {
  const { positionals } = parseFlags(argv);
  const receiptPath = positionals[1] ?? flagString(flags, "in");
  if (!receiptPath) {
    return usageError("dirgha serve verify: <receipt.json> is required");
  }
  const publicKeyPath = flagString(flags, "public-key") ?? flagString(flags, "key");
  if (!publicKeyPath) {
    return usageError("dirgha serve verify: --public-key <file> is required");
  }
  let receipt: unknown;
  let publicKey: string;
  try {
    receipt = readJsonFile(resolve(ctx.cwd, receiptPath));
    publicKey = readFileSync(resolve(ctx.cwd, publicKeyPath), "utf8");
  } catch (error) {
    return usageError(`dirgha serve verify: ${(error as Error).message}`);
  }
  const verification = verifyServingBenchmarkReceipt(receipt, { publicKey });
  const summary = verification.ok && verification.payload
    ? summarizeServingBenchmark(verification.payload)
    : null;
  if (asJson) {
    emitJson({ verb: "serve verify", ...verification, ok: verification.ok, summary });
  } else if (verification.ok) {
    stdout.write(`verified · kind ${verification.kind} · ${verification.trust}\n`);
    if (summary) stdout.write(`${formatSummary(summary)}\n`);
  } else {
    stderr.write(`verification failed: ${verification.reason}\n`);
  }
  return verification.ok ? 0 : 1;
}

export const serveSubcommand: Subcommand = {
  name: "serve",
  description: "Local vLLM serving benchmark with pinned config and signed receipts",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const asJson = flags.json === true;
    const sub = positionals[0];

    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      stdout.write(HELP);
      return 0;
    }
    if (sub === "probe") return runProbe(flags, asJson);
    if (sub === "bench") return runBench(flags, ctx, asJson);
    if (sub === "keygen") return runKeygen(flags, ctx, asJson);
    if (sub === "verify") return runVerify(argv, flags, ctx, asJson);
    stdout.write(`unknown serve command: ${sub}\n\n${HELP}`);
    return 2;
  },
};
