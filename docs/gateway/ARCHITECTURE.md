# Dirgha Gateway Architecture

This document describes the gateway surfaces in the Dirgha repository as they
exist today. It is a review of the implementation, not a roadmap claim: every
capability below is marked present, partial, or missing with file pointers.

## Components

| Component | Location | Responsibility |
|---|---|---|
| Local HTTP reverse proxy | `src/gateway/server.ts` | Loopback listener, Host/Origin/CORS checks, auth, health, framing validation, slowloris timeouts, routing to wire handlers |
| Wire proxy handlers | `src/gateway/upstream-proxy.ts` | Anthropic `/v1/messages` and OpenAI `/v1/chat/completions` proxying, request body limits, upstream error sanitization, injection policy application, model/credential resolution, tool-call interception |
| Hardening policy modules | `src/gateway/hardening/` | Inbound prompt-injection scanner with log/block/sanitise actions (`injection.ts`), per-provider named credential maps with fail-closed selection (`credentials.ts`), model-aware routing table with unknown-model policy (`model-routing.ts`), streaming token-usage capture (`stream-usage.ts`) |
| Observability | `src/gateway/observability/` | Per-tenant budgets/rate limits (`budget.ts`), hash-chained bounded usage ledger (`ledger.ts`), redacted Prometheus metrics (`metrics.ts`), model price table (`prices.ts`), request-id correlation (`trace.ts`), instrumentation wiring (`instrumentation.ts`) |
| Security primitives | `src/gateway/security.ts` | Constant-time token compare, Host/Origin rules, HTTP framing/smuggling validation, upstream SSRF URL validation, DNS resolution checks |
| Secret redaction | `src/gateway/redaction.ts` | Redacts bearer tokens, API-key-shaped strings, credential header assignments, and known environment secrets from logs/errors/ledger entries |
| Provider cascade | `src/gateway/router.ts` | Ordered provider list, 429/5xx/network retry with bounded attempts/backoff, health cooldown, no retry on 4xx auth, injectable transport/clock/sleep |
| SSE streaming interceptor | `src/gateway/streaming.ts` | Anthropic/OpenAI SSE pass-through, tool-call buffering/evaluation, fail-closed refusal, backpressure, bounded buffering, UTF-8 chunk reassembly; response-side `block` ends with a documented error event recording `partial_delivered`; tool-argument scans flush at message_stop/[DONE]/EOF |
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
   10 MB streaming limit, parses a JSON object, and applies the inbound
   prompt-injection policy (`hardening/injection.ts`): findings are structured
   with redacted snippets, logged as rule ids only, and the configured action
   applies — `log` (default, pass through), `block` (400 with rule ids and no
   upstream call), or `sanitise` (strip hidden characters, neutralise
   chat-template delimiters, note via `X-Dirgha-Injection-Action`).
4. Model-aware routing (`hardening/model-routing.ts`, configured via options or
   `DIRGHA_MODEL_ROUTING`) resolves the requested model id to a named provider
   and upstream model via exact, prefix, and default entries. Unknown models
   fail closed (400) by default or route to a configured named fallback;
   cross-wire routes are refused.
5. Provider credentials: when a provider has a named credential map
   (`hardening/credentials.ts`, options or `DIRGHA_PROVIDER_CREDENTIALS`), the
   documented selection rule picks a credential (explicit
   `x-dirgha-credential` name, else tenant/environment/default); unknown names,
   disallowed tenants, and missing secrets fail closed (503) and secret values
   never appear in errors or logs. Without a map the legacy env/caller-header
   behaviour applies:
   - With gateway auth configured, the gateway injects `ANTHROPIC_API_KEY` or
     `OPENAI_API_KEY` from its own environment and never forwards the gateway
     token to the provider.
   - Without gateway auth, a caller-supplied provider credential may be
     forwarded, with environment provider keys as fallback.
6. `ProviderRouter.send()` selects the next healthy provider from the ordered
   list. Transport errors, 429, and 5xx are retried/failed over up to
   `maxAttempts`; 4xx auth/validation responses are returned immediately and
   never retried. Client disconnects abort the in-flight request.
7. Upstream 2xx responses are either:
   - passed to `streaming.ts` for SSE interception (text streams through,
     tool-call blocks are buffered, validated by `evaluateInterceptedToolCall`,
     and either forwarded canonically or the stream is destroyed fail-closed),
     with parsed events observed by `hardening/stream-usage.ts` so provider-
     reported usage (OpenAI final `usage` chunk under `stream_options.
     include_usage`; Anthropic `message_start`/`message_delta`) is recorded in
     the ledger — otherwise token counts stay honestly `"unknown"`, and by
     `hardening/response-injection.ts` (bounded trailing holdback + new text
     scanned per event; `block` stops before the flagged event, emits a documented error
     event with `partial_delivered`, and records `response_injection`), or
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
compatibility and provider-injection shape of hosted LLM gateways, and now
also covers per-tenant budgets, a usage/cost ledger, redacted metrics,
model-aware routing, named credential maps, and inbound prompt-injection
scanning. Its differentiators are local control, no inbound port by default,
fail-closed Lokahi tool interception, and verifiable local receipts. It still
does not provide a managed multi-region control plane or distributed tracing.

## Capability matrix

| Capability | Status | Evidence / file pointers |
|---|---|---|
| OpenAI-compatible `/v1/chat/completions` | Present | `src/gateway/server.ts`, `src/gateway/upstream-proxy.ts` (non-streaming + SSE; only `n=1`; tool calls filtered through gate) |
| Anthropic `/v1/messages` | Present | `src/gateway/server.ts`, `src/gateway/upstream-proxy.ts` (`/secure-claude` alias; non-streaming + SSE; tool calls filtered through gate) |
| Multi-provider routing + fallback | Present (TS proxy) | `src/gateway/router.ts` (ordered base-URL cascade, health cooldown, retry on 429/5xx/network, no retry on 4xx auth; wired in `server.ts` via `*BaseUrls`, `DIRGHA_*_FALLBACK_URLS`, and named `providers`); model-aware routing table with exact/prefix/default entries and fail-closed unknown-model policy or named fallback (`src/gateway/hardening/model-routing.ts`, `DIRGHA_MODEL_ROUTING`); `crates/llm-router/src/lib.rs` has a separate 4-tier catalog/cascade |
| Streaming (SSE) pass-through | Present | `src/gateway/streaming.ts` (Anthropic/OpenAI SSE, bounded buffering, backpressure, fail-closed tool interception, `StringDecoder` for split UTF-8); parsed events observed by `src/gateway/hardening/stream-usage.ts` for token capture |
| Provider key vault / injection | Present | Local proxy injects env provider keys or per-provider named credentials selected by tenant/environment/default with fail-closed unknown names (`src/gateway/hardening/credentials.ts`, `src/gateway/upstream-proxy.ts`) and never forwards the gateway token; integration vault encryption/injection (`packages/integrations/src/vault.mjs`, `gateway.mjs`); `PrivacyFlow` masking in `crates/llm-router/src/lib.rs` |
| Per-tenant budgets / rate limits | Present (LLM proxy) | `src/gateway/observability/budget.ts` fixed-window request rate limit plus cumulative token/USD budgets per tenant, fail-closed unknown tenants, `429` + `Retry-After`, wired via options or `DIRGHA_TENANT_BUDGETS`; integration spend mandates exist separately (`packages/integrations/src/policy.mjs`) |
| Usage / cost ledger | Present (LLM proxy) | Hash-chained, bounded, rotatable JSONL usage ledger recording one record per completed request (`src/gateway/observability/ledger.ts`, `instrumentation.ts`), real token/cost from non-streaming responses and from streaming responses when the provider reports usage (`src/gateway/hardening/stream-usage.ts`; OpenAI `stream_options.include_usage`, Anthropic `message_start`/`message_delta`), `"unknown"` otherwise; plus signed tool-decision audit ledger (`src/gateway/audit/audit-ledger.ts`, `audit-chain.ts`) and integration call/spend audit (`packages/integrations/src/audit.mjs`) |
| Audit receipts | Present | Ed25519 signed JSONL chain + signed tip/high-water/append intent + cross-process lock (`src/gateway/audit/*`); hash-chained integration audit (`packages/integrations/src/audit.mjs`); Rust ledger in host crate |
| Retries / timeouts | Present | `src/gateway/router.ts` (bounded retries/backoff/cooldown), `src/gateway/security.ts` (`headersTimeout`, `requestTimeout`, `keepAliveTimeout`, upstream idle timeout), `src/gateway/upstream-proxy.ts` (504 on timeout, client-disconnect abort) |
| Prompt-injection / PII masking | Partial | Inbound OpenAI and Anthropic chat messages (system/user/tool content, content parts, `tool_result` text) are scanned for instruction overrides, role spoofing, delimiter escapes, exfiltration, hidden/zero-width text, and encoded payloads; structured findings carry redacted snippets only, and the configurable action is `log` (default), `block` (400), or `sanitise` (strip hidden chars, neutralise delimiters) (`src/gateway/hardening/injection.ts`, `upstream-proxy.ts`, `DIRGHA_GATEWAY_INJECTION_ACTION`). Model output is scanned on the response side with the same rules (`hardening/response-injection.ts`, both wires, non-streaming and SSE): all assistant JSON fields are joined into one transcript, and SSE keeps a bounded 4,096-char trailing holdback of whitespace-collapsed assistant text and scans holdback + new text per event (linear work, bounded holdback), so arbitrary split points within the holdback, tool arguments, reasoning fields and `content_block_start` text are covered, with tool-argument accumulators flushed at `message_stop`/`[DONE]`/EOF; default `log` forwards output unchanged and logs rule ids only (marker header `x-dirgha-response-injection` on non-streaming responses), `block` returns a 502 refusal (non-streaming) or stops before the flagged SSE event, emits a documented `response_injection_blocked` error event with `partial_delivered`, and records `response_injection` status 502 in metrics/ledger; reaching the scan cap under `block` fails closed with `scan-limit` (`DIRGHA_GATEWAY_RESPONSE_INJECTION_ACTION`). Detection is heuristic and quoted/code spans are skipped for prose rules; `PrivacyFlow` secret/PII handle masking remains in `crates/llm-router/src/lib.rs`; tool enforcement is the real boundary |
| Observability | Present | Redacted Prometheus `/metrics` (request/error/latency/token/cost metrics plus per-tenant budget gauges), `X-Request-Id` correlation, hash-chained usage ledger, `/health` and `/v1/health`, redacted console diagnostics, `ProviderRouter.describeProviders()`, signed audit ledger (`src/gateway/observability/*`, `src/gateway/server.ts`). No distributed tracing or provider-health HTTP endpoint |

## Verification

See `docs/gateway/VERIFICATION.md` for exact commands and results, and
`docs/gateway/SECURITY-REVIEW.md` for the threat/mitigation review.
