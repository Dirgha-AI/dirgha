# Serving throughput and cost benchmark

<!-- evidence: src/serving/__tests__/benchmark.test.ts src/serving/__tests__/receipt.test.ts src/providers/__tests__/vllm.test.ts -->

`dirgha serve` measures a grounded serving path for local models: a vLLM
provider adapter behind the existing model-provider port (`vllm/<model>`),
and a benchmark harness that pins exact hardware, quantisation,
batch/concurrency and KV-cache configuration and binds the measured numbers
into a signed `dirgha.receipt/v1` artifact (kind `serve.benchmark`).

## Provider adapter

```bash
VLLM_BASE_URL=http://127.0.0.1:8000 dirgha --model vllm/Qwen/Qwen3-8B "hello"
```

- Prefix: `vllm/` (e.g. `vllm/Qwen/Qwen3-8B`).
- Base URL: `VLLM_BASE_URL` or `VLLM_URL`, default `http://127.0.0.1:8000`.
  Both the root URL and a `/v1` API URL are accepted.
- API key: `VLLM_API_KEY` (optional, for `vllm serve --api-key`).
- Tool calls use the OpenAI-compatible `tools` field; the endpoint is OpenAI-compatible.

## Benchmark

```bash
# 1. One-time signing key (Ed25519; public key written next to it)
dirgha serve keygen --out bench.key.pem

# 2. Confirm the server serves the model you are pinning
dirgha serve probe --base-url http://127.0.0.1:8000 --json

# 3. Validate the pins and the server without sending inference traffic
dirgha serve bench --config pins.json --base-url http://127.0.0.1:8000 --dry-run

# 4. Run the benchmark and write the signed receipt
dirgha serve bench --config pins.json --base-url http://127.0.0.1:8000 \\
  --signing-key bench.key.pem --receipt-out serving-bench.json

# 5. Verify offline (signature, config digest and every mirrored pin)
dirgha serve verify serving-bench.json --public-key bench.pub.pem
```

Start the server with flags that match the pin file, so the pins describe the
configuration actually running:

```bash
vllm serve Qwen/Qwen3-8B \\
  --max-model-len 8192 --max-num-seqs 16 --max-num-batched-tokens 8192 \\
  --gpu-memory-utilization 0.9 --block-size 16 --kv-cache-dtype auto
```

### Pin file (`dirgha.serve.config/v1`)

```json
{
  "schema": "dirgha.serve.config/v1",
  "model": { "id": "Qwen/Qwen3-8B", "revision": "a1b2c3d" },
  "quantisation": "bf16",
  "hardware": {
    "gpu": { "model": "L4", "count": 1, "vram_mib": 24576, "driver": "550.54.14", "cuda": "12.4" },
    "host": { "cpu": "EPYC 7B13", "cpu_cores": 8, "ram_mib": 32768, "hostname": "gpu-box-1" }
  },
  "batching": { "concurrency": 8, "max_num_seqs": 16, "max_num_batched_tokens": 8192 },
  "kv_cache": {
    "gpu_memory_utilization": 0.9,
    "max_model_len": 8192,
    "block_size": 16,
    "kv_cache_dtype": "auto",
    "enable_prefix_caching": false,
    "swap_space_gib": 0
  },
  "workload": {
    "prompt": "Write a short function that reverses a linked list.",
    "max_output_tokens": 256,
    "requests": 32,
    "warmup_requests": 2,
    "temperature": 0,
    "seed": 42
  },
  "cost": { "usd_per_hour": 0, "basis": "InstaBox grant credits, $0 cash" },
  "server": { "base_url": "http://127.0.0.1:8000" }
}
```

Required fields are validated fail-closed (`schema`, `model.id`,
`quantisation`, `hardware.gpu.{model,count,vram_mib}`, `batching.concurrency`,
`batching.max_num_seqs`, `kv_cache.{gpu_memory_utilization,max_model_len}`,
`workload.{prompt,max_output_tokens,requests}`, `cost.{usd_per_hour,basis}`).
Documented defaults fill the rest before hashing, so the digest covers them:
`batching.max_num_batched_tokens = max(concurrency * 1024, 2048)`,
`kv_cache.block_size = 16`, `kv_cache.kv_cache_dtype = "auto"`,
`kv_cache.enable_prefix_caching = false`, `kv_cache.swap_space_gib = 0`,
`workload.warmup_requests = 0`, `workload.temperature = 0`,
`workload.seed = 42`.

The harness also checks the pin against the server: the model id must be in
`/v1/models`, and `kv_cache.max_model_len` must not exceed the served
`max_model_len`. The server's `/metrics` gauges (when Prometheus is enabled)
are recorded in the receipt's `probe` block.

### What is measured

- Closed-loop concurrency: exactly `batching.concurrency` requests are in
  flight at a time; `workload.requests` requests are timed after
  `workload.warmup_requests` unmeasured warm-up calls.
- Timed per request: time to first content delta (TTFT) and total time.
- Tokens: from the server's `usage` block (`tokens_source: "usage"`); when a
  server omits usage, content deltas are counted and flagged as
  `tokens_source: "delta_count"` (or `"mixed"`).
- Throughput: output tok/s, total tok/s and requests/s over the wall time of
  the timed block, plus the mean per-request output tok/s.
- Latency: mean, p50, p95, p99, min, max for total latency and TTFT.
- Cost: `wall_hours * cost.usd_per_hour`; $ per million output tokens and per
  million total tokens. When the hardware is owned or grant-credit-funded set
  `usd_per_hour` to the rate that applies (`0` for $0 cash) and say so in
  `cost.basis`.

### Receipt

`serve bench` returns a canonical `dirgha.receipt/v1` with kind
`serve.benchmark` (payload schema `dirgha.serve.benchmark/v1`). The payload
embeds the normalized config, its SHA-256 (`config_digest`), and mirrors the
pins at top level (`hardware`, `quantisation`, `batching`, `kv_cache`,
`cost`), the server probe, and the full metrics.

Verification (`dirgha serve verify` or `dirgha receipt verify`) checks the
Ed25519 signature, the receipt kind, the recomputed config digest, that every
mirrored pin equals the embedded config, and that the metrics' cost rate
equals `cost.usd_per_hour`. A number altered after signing fails signature
verification; numbers re-labelled with a different hardware, quantisation,
batch/concurrency or KV-cache setting fail the digest/pin checks even when
re-signed with a valid key.

Numbers from different `config_digest` values are not comparable. Compare
receipts by matching the digest or by diffing the embedded config.

## Status

The adapter, harness and receipt verification are covered by offline tests
against a loopback vLLM-shaped server (`src/serving/__tests__/`,
`src/cli/subcommands/__tests__/serve.test.ts`). No GPU benchmark run has been
recorded in this repository yet; the first real numbers come from running the
commands above on a GPU box and keeping the signed receipt.
