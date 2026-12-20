# Dirgha Gateway Architecture

This document describes the gateway surfaces in the Dirgha repository as they
exist today. It is a review of the implementation, not a roadmap claim: every
capability below is marked present, partial, or missing with file pointers.

## Components

| Component | Location | Responsibility |
|---|---|---|
| Local HTTP reverse proxy | `src/gateway/server.ts` | Loopback listener, Host/Origin/CORS checks, auth, health, framing validation, slowloris timeouts, routing to wire handlers |
| Wire proxy handlers | `src/gateway/upstream-proxy.ts` | Anthropic `/v1/messages` and OpenAI `/v1/chat/completions` proxying, request body limits, upstream error sanitization, tool-call interception |
| Security primitives | `src/gateway/security.ts` | Constant-time token compare, Host/Origin rules, HTTP framing/smuggling validation, upstream SSRF URL validation, DNS resolution checks |
| Secret redaction | `src/gateway/redaction.ts` | Redacts bearer tokens, API-key-shaped strings, credential header assignments, and known environment secrets from logs/errors/ledger entries |
| Provider cascade | `src/gateway/router.ts` | Ordered provider list, 429/5xx/network retry with bounded attempts/backoff, health cooldown, no retry on 4xx auth, injectable transport/clock/sleep |
| SSE streaming interceptor | `src/gateway/streaming.ts` | Anthropic/OpenAI SSE pass-through, tool-call buffering/evaluation, fail-closed refusal, backpressure, bounded buffering, UTF-8 chunk reassembly |
| Tool/policy interceptor | `src/gateway/interceptor.ts` | Classifies tool calls and evaluates Lokahi WASM gate + declarative policy; re-exports audit APIs |
| Audit ledger modules | `src/gateway/audit/` | Ed25519-signed hash-chained ledger, signed tip/high-water/append intent, cross-process lock, Windows handle helper, keypair/trust anchor management |
| Outbound tunnel | `src/gateway/tunnel.ts` | Optional outbound WebSocket relay client for remote cockpit access |
| Rust LLM router | `crates/llm-router/src/lib.rs` | 4-tier provider catalog/cascade, `PrivacyFlow` secret/PII handle masking, HTTP chat dispatch helpers |
| Integration execution gateway | `packages/integrations/src/gateway.mjs` | Catalog/vault/policy/approval/audit execution gateway for third-party tool integrations (separate process/package) |

## Data flow

1. A client sends a request to the local gateway (`127.0.0.1` by default).
2. `server.ts` validates HTTP framing (`validateRequestFraming`), then applies
   Host allowlist/loopback checks, Origin/CORS rules, and gateway auth
   (`authenticateGatewayToken`). Non-loopback binds refuse to start without a
   gateway token.
3. The matching wire handler in `upstream-proxy.ts` reads the body with a
   10 MB streaming limit, parses a JSON object, and builds the upstream
   credential header:
   - With gateway auth configured, the gateway injects `ANTHROPIC_API_KEY` or
     `OPENAI_API_KEY` from its own environment and never forwards the gateway
     token to the provider.
   - Without gateway auth, a caller-supplied provider credential may be
     forwarded, with environment provider keys as fallback.
4. `ProviderRouter.send()` selects the next healthy provider from the ordered
   list. Transport errors, 429, and 5xx are retried/failed over up to
   `maxAttempts`; 4xx auth/validation responses are returned immediately and
   never retried. Client disconnects abort the in-flight request.
5. Upstream 2xx responses are either:
   - passed to `streaming.ts` for SSE interception (text streams through,
     tool-call blocks are buffered, validated by `evaluateInterceptedToolCall`,
     and either forwarded canonically or the stream is destroyed fail-closed),
     or
   - read with a 10 MB cap, JSON-validated, and tool calls filtered through
     `evaluateInterceptedToolCall` before the response is returned.
6. Every tool decision is written to the workspace audit ledger through
   `logActivity`/`logActivityAsync`. Entries are sanitized by `redactSecrets`,
   hashed into a SHA-256 chain, signed with Ed25519, and committed with a signed
   tip under a cross-process lock.
7. Non-2xx upstream responses are mapped to generic gateway errors (429 keeps a
   safe numeric `Retry-After`; 5xx becomes 502; other 4xx becomes 502); the
   upstream body is never forwarded to the client.

## Trust boundaries

- **Client → local gateway listener.** Untrusted network/browser input.
  Defended by framing validation, Host/Origin checks, auth, body limits,
  timeouts, and error sanitization. The default bind is loopback; a
  non-loopback bind requires a token.
- **Gateway → upstream provider.** The configured base URLs are trusted
  configuration, but still validated against SSRF (HTTPS required except
  loopback, no embedded credentials, private/reserved IP literals rejected,
  DNS answers validated and pinned). The gateway never derives the upstream
  host from request headers and does not follow redirects.
- **Gateway → local audit storage.** The ledger and keys live in the workspace
  `data/` directory and `~/.dirgha/audit-*`; path helpers reject linked
  segments, permissions are restricted, and each append re-verifies the chain
  and signed tip.
- **Gateway → provider credential material.** Provider keys and the gateway
  token are process environment/configuration secrets. They are never logged,
  never placed in client error bodies, never written to audit entries, and the
  gateway token is never forwarded upstream.
- **Optional tunnel.** `tunnel.ts` is an outbound relay client; it is not part
  of the local request path and is not required for the gateway to operate.

## Comparison with hosted LLM gateways

Hosted LLM gateways typically centralize provider credentials, multi-provider
routing, per-tenant quotas/cost accounting, and observability behind a managed
service. The Dirgha gateway is a local, loopback-first proxy with deterministic
tool-call enforcement and a local signed audit ledger. It shares the wire
compatibility and provider-injection shape of hosted LLM gateways, but its
differentiators are local control, no inbound port by default, fail-closed
Lokahi tool interception, and verifiable local receipts. It does not yet match
hosted LLM gateways on per-tenant LLM budgets, token/cost accounting, or
managed observability.

## Capability matrix

| Capability | Status | Evidence / file pointers |
|---|---|---|
| OpenAI-compatible `/v1/chat/completions` | Present | `src/gateway/server.ts`, `src/gateway/upstream-proxy.ts` (non-streaming + SSE; only `n=1`; tool calls filtered through gate) |
| Anthropic `/v1/messages` | Present | `src/gateway/server.ts`, `src/gateway/upstream-proxy.ts` (`/secure-claude` alias; non-streaming + SSE; tool calls filtered through gate) |
| Multi-provider routing + fallback | Partial | `src/gateway/router.ts` (ordered base-URL cascade, health cooldown, retry on 429/5xx/network, no retry on 4xx auth; wired in `server.ts` via `*BaseUrls` and `DIRGHA_*_FALLBACK_URLS`). Missing per-provider credential maps and model-aware routing in the proxy; `crates/llm-router/src/lib.rs` has a separate 4-tier catalog/cascade |
| Streaming (SSE) pass-through | Present | `src/gateway/streaming.ts` (Anthropic/OpenAI SSE, bounded buffering, backpressure, fail-closed tool interception, `StringDecoder` for split UTF-8) |
| Provider key vault / injection | Present | Local proxy injects env provider keys and never forwards the gateway token (`src/gateway/upstream-proxy.ts`); integration vault encryption/injection (`packages/integrations/src/vault.mjs`, `gateway.mjs`); `PrivacyFlow` masking in `crates/llm-router/src/lib.rs` |
| Per-tenant budgets / rate limits | Missing (LLM proxy) | No per-tenant token/cost budget or rate limiter in `src/gateway/`. Only transport limits exist (10 MB body, SSE buffer caps, connection timeouts). Integration spend mandates exist separately (`packages/integrations/src/policy.mjs`) |
| Usage / cost ledger | Partial | Signed tool-decision audit ledger (`src/gateway/audit/audit-ledger.ts`, `audit-chain.ts`); integration call/spend audit (`packages/integrations/src/audit.mjs`). Local LLM proxy does not record token usage or dollar cost per request |
| Audit receipts | Present | Ed25519 signed JSONL chain + signed tip/high-water/append intent + cross-process lock (`src/gateway/audit/*`); hash-chained integration audit (`packages/integrations/src/audit.mjs`); Rust ledger in host crate |
| Retries / timeouts | Present | `src/gateway/router.ts` (bounded retries/backoff/cooldown), `src/gateway/security.ts` (`headersTimeout`, `requestTimeout`, `keepAliveTimeout`, upstream idle timeout), `src/gateway/upstream-proxy.ts` (504 on timeout, client-disconnect abort) |
| Prompt-injection / PII masking | Partial | `src/gateway/upstream-proxy.ts` warns on overt injection markers in Anthropic user messages only (no blocking, no OpenAI scan); `PrivacyFlow` secret/PII handle masking in `crates/llm-router/src/lib.rs`; tool enforcement is the real boundary |
| Observability | Partial | Redacted console diagnostics, `/health` and `/v1/health`, `ProviderRouter.describeProviders()`, signed audit ledger. No metrics endpoint, tracing, structured log sink, or provider-health HTTP endpoint |

## Verification

See `docs/gateway/VERIFICATION.md` for exact commands and results, and
`docs/gateway/SECURITY-REVIEW.md` for the threat/mitigation review.
