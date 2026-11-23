# Dirgha Cluster — Audit Addendum (Post-Commits 338f7dd & 8307f85)

**Auditor:** Independent Principal Systems & Security Auditor
**Date:** Mon 23 November 2026
**Supersedes:** `AUDIT_REPORT_CLUSTER_PILLAR1_2_2026-11-23.md` (original findings)
**Commits reviewed:** `338f7dd` (HTTP/SSE daemon + Ed25519 auth + 70-byte frame) and `8307f85` (GGUF header parser)

---

## Governance note — GitHub rule

The 4 commits now on `origin/main` (`0a784ca`, `60a43f3`, `338f7dd`, `8307f85`) were authored by **Salik Shah** (`salik.shah@gmail.com`), not by me. I did not push anything. The local working tree is clean and up to date with `origin/main`. This is consistent with Salik Shah's standing instruction: he pushes his own work; I do not push to any remote.

---

## Completion update — 23 Nov 2026 (later session, supersedes R-2/R-3/R-4 below)

An OpenCode session continued this audit and left the TCP layer **mid-refactor and
uncompilable** (tokio async code with `std::io` imports after tokio was removed).
That work has now been finished:

| Gap | Status now | Evidence |
|:--|:--|:--|
| R-1 GGUF parser wired to engine | **RESOLVED** by local commit `03c2aa8` (prior session) | `load_gguf_model`, `load_and_partition_gguf`, `estimated_weight_bytes`; real layer count used in partitioning. Actual tensor execution still absent — see below. |
| R-2 P2P TCP transport | **RESOLVED** (this session) | `transport.rs` rewritten with `std::net` + threads: `send_frame`, `recv_frame`, `TcpAcceptor`, `connect`, length-prefix framing, 64 MB allocation cap, 30 s read timeout, `ConnectionClosed` handling. Exported in `lib.rs`. No tokio, no new crates. |
| R-3 Port conflation in `run` | **RESOLVED** by `03c2aa8` | CLI reports actual coordinator port from node address. |
| R-4 Provider error boundary | **RESOLVED** by `03c2aa8` | `ClusterProvider.stream` yields structured `error` event with `dirgha cluster serve` guidance on ECONNREFUSED. |

Why `std::net` instead of tokio: the host toolchain is `x86_64-pc-windows-gnu` and
`dlltool.exe` is missing; adding tokio pulls `windows-sys` and breaks the build.
Blocking sockets with one thread per peer keeps the workspace dependency-free.

**Verification re-run after the fix:**
- `cargo test -p dirgha-cluster` → **12 passed, 0 failed** (3 new TCP tests: roundtrip, payload-too-large, clean-close; plus the 2 existing frame tests and 7 engine/gguf/partition/discovery tests)
- `cargo check --workspace` → clean
- `npm run typecheck` → exit 0
- vitest (daemon + cluster + dispatch) → **41 passed**
- `Cargo.toml` and `Cargo.lock` restored to HEAD — no dependency added
- No push; all changes local (see governance rule)

**Still genuinely open:** real tensor execution (`step_forward` echoes input),
mDNS/UDP discovery on 54124, TS `join` still fabricates a remote node instead of
opening a socket, RadixAttention prefix caching, and resilience/backpressure.
The TCP frame transport is now available as the foundation for the worker ring.

## Updated scorecard

| Target | Area | Prior verdict | Updated verdict | Change |
|:--|:--|:--|:--|:--|
| **A** | Rust Core Engine (`crates/dirgha-cluster`) | WARN | **WARN → improved** | GGUF parser added (8307f85); transport hardened to 70-byte Blake3 + nonce (338f7dd); discovery gets trusted-leader pubkey + real timestamps. Still no P2P TCP transport, no compute-backend binding, no actual model inference. |
| **B** | TypeScript CLI & Provider Integration | WARN | **WARN → improved** | Real HTTP/SSE daemon on 54125 (`daemon.ts`); `serve`/`start` CLI subcommand; real Ed25519 join tokens (node:crypto) that match the Rust verifier; `isKnownProvider("cluster")` fixed. Still simulated inference (hardcoded words), no real P2P node connection on `join`, `run` still cites port 4000. |
| **C** | Model Catalog Synchronizer Skill | PASS | **PASS** | Unchanged. |
| **D** | Strategy Blueprints | PASS | **PASS** | Unchanged. |
| **E** | LOKAHI Stability Check | PASS | **PASS** | Unchanged (102/102). |

**Verification confirmed by re-running:**
- `cargo test -p dirgha-cluster` → **6 passed, 0 failed** (partitioner ×1, gguf ×2, transport ×2, discovery ×1)
- TS vitest (daemon + cluster + dispatch) → **41 passed** (daemon 7, cluster 4, dispatch 30)
- `npm run typecheck` / `npm run build` → exit 0
- `bin/dirgha.mjs cluster --help` → works, now lists `serve`/`start`

---

## What was RESOLVED by commits 338f7dd + 8307f85

### B-1 / B-5 — Join-token crypto & provider registry (FIXED)
- `cluster.ts` `init` now generates a real Ed25519 keypair via `node:crypto` (`generateKeyPairSync("ed25519")`), signs `clusterId:expireSec`, and emits `dirgha-join_<id>:<expire>:<pubkey_hex>:<sig_hex>` — byte-for-byte compatible with Rust `ClusterAuth::verify_join_token`.
- `cluster.ts` `join` verifies the token in TS (`createPublicKey` + `verify`), checking 32-byte pubkey / 64-byte signature lengths and expiry.
- `isKnownProvider("cluster")` now returns `true` (dispatch.ts line 177).

### B-3 — Dead endpoint on 54125 (FIXED)
- `src/cluster/daemon.ts` is a real `node:http` server listening on `127.0.0.1:54125` with:
  - `GET /health`, `GET /v1/health`
  - `GET /v1/models` (OpenAI model list)
  - `GET /api/cluster/topology`
  - `POST /v1/chat/completions` (streaming SSE + non-streaming, OpenAI-shaped)
  - `POST /v1/messages` (streaming SSE + non-streaming, Anthropic-shaped)
- `cluster.ts` gained a `serve`/`start` subcommand that launches the daemon.
- `ClusterProvider` (port 54125) now has a live listener to talk to.

### A-2 / A-3 — Transport integrity & trusted-leader validation (FIXED)
- `transport.rs` header grew from 34 to **70 bytes**: added `sequence_nonce` (u64) and a full **32-byte Blake3 checksum** over header[0..38] + payload. Added `test_tampered_frame_detection` (header tamper + payload tamper both detected).
- `discovery.rs` `verify_join_token` accepts an optional `trusted_leader_pubkey: Option<&[u8; 32]>` and rejects tokens signed by untrusted keys. `ClusterTopology::created_at_unix_ms` now set to real wall-clock time (was hardcoded 0).

### A-5 / new — GGUF header parser (ADDED)
- `crates/dirgha-cluster/src/gguf.rs` (403 lines): zero-dependency GGUF v2/v3 reader parsing magic, version, tensor count, metadata KV, architecture, block_count/layer_count, embedding_length, context_length, and per-tensor offsets. Includes `group_tensors_by_layer` (e.g. `blk.0.attn_q.weight` → layer 0). Two unit tests pass (summary parsing + invalid magic rejection).

---

## What REMAINS broken / unimplemented (R-2/R-3/R-4 resolved above; text kept as historical record)

These are the genuine gaps that still block a functional distributed inference engine:

### R-1. No actual model inference (critical)
`src/cluster/pipeline.ts` `simulatePipelineStream` yields **hardcoded words** (`[Dirgha Cluster: ...] Processed prompt across N pipeline partitions ...`) with a 25 ms `setTimeout` per word. It is a **simulation**, not inference:
- The GGUF parser (`gguf.rs`) exists but is **not wired to any model loading or layer execution**.
- No `libllama` / `candle` C-FFI binding, no `Backend` trait, no `Session`, no `forward(activation)`.
- `ClusterEngine::step_forward` (Rust) still echoes input unchanged.

### R-2. No P2P node-to-node networking (critical)
- `transport.rs` defines the wire frame but there is **no `tokio` TCP listener/client**, no length-prefixed stream transport, no activation ring.
- The daemon is **HTTP client→coordinator**, not P2P worker→worker activation forwarding.
- `cluster.ts` `join` validates the token cryptographically (good) but then **fabricates** a `remote_leader` node and saves a local state file — it never opens a socket to the peer, never performs a handshake, never exchanges topology.
- No mDNS/UDP discovery (architecture doc specifies port 54124).

### R-3. Port conflation in `run` (minor)
- `cluster run` still reports `endpoint: http://localhost:4000/v1/chat/completions`, but the cluster coordinator daemon runs on **54125**. The gateway (4000) and coordinator (54125) remain conflated in CLI output.

### R-4. No error boundaries / resilience
- `ClusterProvider.stream` blindly POSTs to `localhost:54125`; connection failure → raw fetch error, no retry, no fallback, no graceful degradation.
- No per-request timeouts, no circuit breaker, no backpressure, no OOM guard on slice assignment.

---

## Corrected next-steps roadmap (replaces original Phase 1–5)

Since the HTTP/SSE daemon (old Phase 1) is now **done**, the roadmap shifts forward. Exact implementation order:

### Phase 1: Real model inference via GGUF + libllama/Candle (Weeks 1–2)
**Goal:** Each node executes its assigned layer slice on real weights instead of hardcoded words.

1. In `crates/dirgha-cluster`, add a `backend/` module with a `Backend` trait: `load_layer_slice(model_path, start_layer, end_layer) -> Session`, `forward(activation: &[u8]) -> Vec<u8>`.
2. Choose primary engine: `libllama` (gguf) C-FFI via `cc`/`libc` bindings, with `candle-core` + `candle-transformers` as the pure-Rust CPU fallback (per `DIRGHA_CLUSTER_P2P_ARCHITECTURE.md` Module 4).
3. Wire `GgufReader::parse_summary` to obtain real `layer_count`, `embedding_dimension`, and per-layer tensor offsets; pass real `model_weight_bytes` to `partition_layers` instead of the hardcoded 42 GB.
4. Replace `simulatePipelineStream` in `pipeline.ts` to drive the actual backend session for the node's `LayerRange`, returning real activations.
5. **DoD:** `dirgha cluster serve` + `dirgha cluster run llama-3.3-70b` produces a real sampled token from a GGUF model on CPU (no GPU required).

### Phase 2: P2P node-to-node activation ring (Weeks 2–3)
**Goal:** Workers actually receive and forward activations over TCP.

1. Add `tokio` + `tokio-util` to `crates/dirgha-cluster/Cargo.toml` (runtime feature).
2. Implement `TcpTransport` in `transport.rs`: `TcpListener` on 54125, async `send_frame`/`recv_frame` using length-prefix framing over the existing 70-byte header.
3. Implement worker node logic in `engine.rs`: accept partition plan from leader, open TCP to the upstream node, run its layer slice, forward `ActivationResult` downstream.
4. `cluster.ts` `join`: after token verification, open a real socket to `peerAddr`, perform handshake, register the local worker in the live topology (replace the fabricated `remote_leader`).
5. **DoD:** Two processes on localhost can pass a `TensorFrame` activation through the ring end-to-end; `cargo test` includes a TCP roundtrip test.

### Phase 3: mDNS discovery + trusted leader tokens (Week 3)
1. Implement mDNS/UDP discovery on port 54124 (architecture doc Module 1): nodes broadcast `{node_id, pubkey, available_vram_bytes, backend, lan_address}`.
2. Leader maintains a trusted-pubkey allowlist; `verify_join_token` rejects unknown keys (already supported in Rust).
3. `created_at_unix_ms` and token expiry now meaningful (already fixed).
4. **DoD:** Two machines on the same LAN can `dirgha cluster init` / `dirgha cluster join` and see each other in `cluster status` with verified Ed25519 tokens.

### Phase 4: SGLang RadixAttention prefix caching (Week 4)
1. Port `sglang/srt/mem_cache/radix_cache.py` into Dirgha's context engine as `RadixCache` (radix-tree keyed by token-id prefix; `lookup`/`insert`/`evict`).
2. Wire into the coordinator: cache system-prompt/context KV; skip prefill on hit.
3. Bound cache (e.g. 25% of pooled VRAM) with LRU eviction.
4. **DoD:** Repeated agent turns sharing a system prefix show ≥5× prefill latency reduction (~15 ms hit vs ~800 ms miss).

### Phase 5: Resilience & observability (Week 5)
1. Per-request timeouts + circuit breaker on activation transfers; slow/dead node → re-partition or deterministic error within timeout.
2. Backpressure: full downstream queue pauses upstream.
3. `ClusterProvider.stream`: on connection failure to 54125, return structured error + optional fallback (local CPU model / OpenRouter).
4. Fix `run` endpoint citation (54125 not 4000).
5. `cluster status` liveness column (last heartbeat, backend, per-node memory utilization).
6. **DoD:** Killing a mid-inference worker does not hang the coordinator; it re-partitions or fails fast.

---

## Bottom line

Commits `338f7dd` and `8307f85` (Salik Shah's own work) converted `dirgha cluster` from a **pure JSON-file simulation** into a **real HTTP/SSE coordinator daemon on port 54125 with genuine Ed25519 join tokens and a hardened 70-byte Blake3 frame**, plus a **zero-dependency GGUF parser**. Tests confirm: Rust 6/6, TS 41/41.

The remaining gap is that **inference is still simulated** (`simulatePipelineStream` emits hardcoded words) and **there is no P2P node-to-node network** (no tokio TCP ring, no mDNS). The GGUF parser is built but not wired to execution. The corrected roadmap above starts with binding real GGUF layer execution (Phase 1), then the P2P activation ring (Phase 2), then discovery (Phase 3), RadixAttention caching (Phase 4), and resilience (Phase 5).

As always: nothing is pushed to `origin/main` by me. Salik's push was his own authorized action; local commits only on my side.