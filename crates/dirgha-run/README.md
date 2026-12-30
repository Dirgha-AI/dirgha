# dirgha-run — sovereign local inference spike

Narrow proof of the Dirgha Run runtime layer: one Rust daemon that runs a local
GGUF model through an engine trait, gates every tool call through Lokahi, signs
an inference receipt and records a deterministic replay log.

This is a spike, not the full product. What works, what is stubbed:

| Piece | State |
|---|---|
| `InferenceEngine` trait (`src/engine.rs`) | Works: `load`, `tokenize`, `detokenize`, `generate`, `health`, `metrics`, capabilities. |
| Embedded llama.cpp/ggml backend (`src/llama.rs`, `csrc/llama_shim.c`) | Works behind the `llama` feature: pinned llama.cpp v1.2.0 (load refuses another version), narrow C ABI, CPU and CUDA builds. Off by default so `cargo test --workspace` stays hermetic. |
| Scripted engine (`src/mock.rs`) | Works: deterministic byte-level engine used by CI and the replay tests. |
| Tool-call parsing (`src/toolcall.rs`) | Works for bare JSON, fenced JSON and `<tool_call>` blocks. |
| Lokahi tool-call gate (`src/gate.rs`) | Works: every parsed call becomes a `lokahi_gate::ActionProposal`; `Allow` is required before any executor runs. Unknown tools fail closed to S2. |
| Tool executor (`src/toolcall.rs`) | Partial: `read_file`, `list_dir` and `write_file` run inside one workspace root (symlinks that leave the workspace are rejected; reads are capped at 1 MiB); `shell` and every other tool are stubbed even when allowed. |
| Signed inference receipts (`src/receipt.rs`) | Works: canonical `dirgha.receipt/v1`, `kind: "inference.generation"`, payload schema `dirgha.inference/v1`, Ed25519, offline verification, receipt hash chain. |
| Deterministic replay (`src/replay.rs`) | Works: hash-chained JSONL log; `replay` verifies the record chain, the receipt chain (`prev_receipt_sha256`), receipts and gate decisions, and re-runs the engine to require identical token ids and determinism hash. Without `--workspace` only the gate decision is compared and no tool runs; with `--workspace` allowed calls are re-executed inside that workspace and their results are compared. |
| Loopback daemon (`src/daemon.rs`) | Works: `GET /health`, `POST /v1/generate`, `POST /v1/verify`, `GET /v1/receipts`; binds `127.0.0.1` or `::1` only (any other host is refused) and has no network client. |
| Scheduler, KV/prefix cache, streaming SSE, OpenAI/Anthropic wire, embeddings, vision | Not in the spike. |

## Build

Default (scripted engine only, no native dependency):

```bash
cargo test -p dirgha-run
```

With embedded llama.cpp (pinned v1.2.0, commit `7b923e60af99239b876f33c192b736623ab573cf`):

```bash
git clone --depth 1 --branch v1.2.0 https://github.com/ggml-org/llama.cpp.git /opt/llama.cpp
cmake -S /opt/llama.cpp -B /opt/llama.cpp/build -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=ON -DGGML_CUDA=ON \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=OFF \
  -DLLAMA_BUILD_TOOLS=OFF -DLLAMA_BUILD_APP=OFF -DLLAMA_BUILD_COMMON=OFF
cmake --build /opt/llama.cpp/build -j
DIRGHA_LLAMA_CPP_DIR=/opt/llama.cpp cargo build -p dirgha-run --release --features llama
```

## Run

```bash
dirgha-run keygen --out state
dirgha-run run --model model.gguf --key state/key.json \
  --system "You are a tool-calling assistant. Reply with one JSON object." \
  --prompt "Read note.txt" --grammar grammars/json.gbnf \
  --workspace ws --state-dir state --deterministic --seed 0 --json
dirgha-run verify --receipt state/receipts/<id>.json --key state/key.json --json
dirgha-run replay --log state/replay.jsonl --key state/key.json --model model.gguf --workspace ws --json
dirgha-run serve --model model.gguf --key state/key.json --bind 127.0.0.1:8737
```

Exit codes: `0` ok, `1` verification failed, `2` usage, `3` engine/runtime
failure (model load, generation, bind/serve), `4` policy denied (with
`--fail-on-deny`), `8` determinism mismatch on replay.

`--deterministic` forces greedy sampling (`temperature 0`, `top_p 1`, `top_k 1`)
and records the effective values in the receipt and replay record.

## Receipt payload

`dirgha.receipt/v1` with `kind: "inference.generation"` and payload schema
`dirgha.inference/v1`: model id/digest/quantization/tokenizer digest, engine
name/version/backend, hardware arch/device/fingerprint, sampling parameters,
input/output digests, token counts, finish reason, structured-output grammar
digest and validity, policy profile/verdict and every gated tool call (tool,
payload, safety class, verdict, rule id, action digest, execution), timings,
determinism hash and `prev_receipt_sha256` for the receipt chain.
