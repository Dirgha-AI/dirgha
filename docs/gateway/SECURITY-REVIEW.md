# Gateway Security Review

Scope: `src/gateway/` (HTTP reverse proxy, streaming interceptor, tool
interceptor, audit ledger) and its interactions with `crates/llm-router` and
`packages/integrations/src/gateway.mjs`. Hosted LLM gateway parity is discussed
neutrally; no competitor names are used.

Each row records a threat, the mitigation in this tree, and any accepted risk
or residual gap.

| Threat | Mitigation | Accepted risk / residual gap |
|---|---|---|
| Gateway token timing attack / credential confusion | Constant-time SHA-256 + `timingSafeEqual` comparison (`security.ts: timingSafeTokenEquals`); Bearer or `x-api-key` only; conflicting credentials rejected; non-loopback bind requires a token (`server.ts`) | Token remains a shared secret in env/options; rotation/expiry is operator-managed |
| Auth bypass via duplicate headers | `validateRequestFraming` rejects duplicate `Host`, `Authorization`, `x-api-key`, `Origin`, tenant/team headers (`security.ts`) | None known |
| HTTP request smuggling | Raw header validation rejects duplicate/conflicting `Content-Length`, `Content-Length` + `Transfer-Encoding`, non-`chunked`/duplicate `Transfer-Encoding`, CR/LF/NUL in values; 400 with connection close (`security.ts`, `server.ts`) | Relies on Node's HTTP parser for malformed request lines; negative tests cover the gateway's own checks |
| Header injection into upstream requests | Only fixed headers are constructed; `anthropic-version` is restricted to a safe character pattern with a default; upstream host comes only from configured base URLs, never request headers (`upstream-proxy.ts`) | None known |
| SSRF to internal/metadata endpoints | `validateUpstreamBaseUrl` requires HTTPS (loopback HTTP only for local test upstreams), rejects userinfo/query/fragment, rejects private/reserved IPv4/IPv6 literals and single-label hosts; `resolveAndValidateUpstreamHost` validates DNS answers and the default transport pins the resolved address; redirects are not followed (`security.ts`, `router.ts`) | `allowPrivateUpstream` explicitly opts into private networks for local setups; DNS validation is per request and the pinned lookup closes the rebinding window for the default transport. Custom injected transports are trusted test seams. |
| Body memory exhaustion / oversized requests | `Content-Length` checked before reading; streaming byte limit (10 MB) enforced before buffering the next chunk; 413 with connection close (`security.ts`, `upstream-proxy.ts`); upstream non-streaming responses capped at 10 MB | Large streaming responses are bounded by SSE buffer/tool-argument/event caps in `streaming.ts`, not a total stream byte cap |
| Slowloris / hung connections | `headersTimeout=15s`, `requestTimeout=120s`, `keepAliveTimeout=5s`, `maxHeadersCount=100` (`security.ts`, `server.ts`); upstream idle timeout defaults to 120s and returns 504; client disconnect aborts the in-flight upstream request (`router.ts`, `upstream-proxy.ts`) | Timeout values are fixed defaults; operators needing different budgets must change code/config in a future option |
| Browser CORS/Origin abuse | Untrusted Host/Origin rejected before CORS headers are set; only localhost/127.0.0.1/Tauri origins or explicit allowlist accepted; browser origins require gateway auth when provider env credentials may be injected; no Origin reflection in errors (`security.ts`, `server.ts`) | Local browser origins are allowed without auth when no provider env credential is configured; loopback bind is the default and token auth is recommended for shared hosts |
| Credential leakage via logs/errors/audit | No header logging; `redactSecrets`/`redactError` applied to gateway logs and tool/stream refusal messages; audit ledger entries sanitized before hashing/signing; known env secrets redacted (`redaction.ts`, `upstream-proxy.ts`, `streaming.ts`, `audit/audit-ledger.ts`) | Non-standard user secrets that do not match credential patterns or configured env names may survive in free-form tool targets; callers should avoid placing raw secrets in tool arguments |
| Upstream error body/key leakage | Non-2xx upstream responses are mapped to generic JSON errors; upstream body is never forwarded; 5xx maps to 502, 429 keeps only a safe numeric `Retry-After`, other 4xx maps to 502; transport errors return generic messages (`upstream-proxy.ts`) | Upstream error status is visible only as a generic class; detailed diagnostics stay server-side (redacted) |
| Provider key exfiltration through gateway token | When gateway auth is configured, the gateway injects its env provider key (or a named credential selected from a per-provider map) and never forwards the gateway token; missing provider credential fails closed with 503 (`upstream-proxy.ts`, `hardening/credentials.ts`; tests in `gateway-stabilization.test.ts`, `credentials.test.ts`) | Caller-supplied provider credentials are forwarded when no credential map is configured and gateway auth is not configured (by design for local use) |
| Provider credential selection abuse (unknown names, cross-tenant use) | Named credential maps validate the explicit `x-dirgha-credential` name against a safe pattern and the map (unknown names fail closed), enforce per-credential tenant allowlists, resolve secrets at selection time only, and fail closed on missing selections/secrets; secret values never appear in errors, logs, metrics, or the ledger (`hardening/credentials.ts`) | Credential rotation/expiry is operator-managed; literal `value` entries in configuration are discouraged in favour of env references |
| Model routing misdirection | Routing tables are validated at startup (providers must exist; malformed tables refuse startup); unknown models fail closed with 400 by default or route to an explicitly configured named fallback; cross-wire targets are refused per request (`hardening/model-routing.ts`, `upstream-proxy.ts`) | None known |
| Fallback retry storms / retry on auth failures | `ProviderRouter` bounds attempts, uses exponential backoff with injectable sleep, cools down failing providers, retries only 429/5xx/network, and returns 4xx auth/validation immediately; all providers unhealthy returns 503 (`router.ts`) | Provider list is static configuration; dynamic discovery is out of scope |
| Prompt injection | Inbound chat messages on both wires (system/user/tool content, content parts, `tool_result` text, Anthropic top-level `system`) are scanned for instruction overrides, role spoofing, chat-template delimiter escapes, exfiltration requests, hidden/zero-width/bidi/tag text, and encoded payloads; findings are structured with redacted bounded snippets, logs emit rule ids only, and the configured action applies — `log` (default), `block` (400 before any upstream call), or `sanitise` (strip hidden characters, neutralise delimiters, note via `X-Dirgha-Injection-Action`) (`hardening/injection.ts`, `upstream-proxy.ts`). Tool execution is additionally enforced fail-closed by the Lokahi WASM gate + policy engine before any tool call is returned or streamed (`interceptor.ts`, `streaming.ts`) | Detection is heuristic: high-severity prose rules skip quoted spans, code fences, inline code, and blockquotes, so an injection wrapped in quoting may only be logged, not blocked; sanitise neutralises structural markers but does not rewrite prose; response-side/model-output injection is not scanned. Enforcement relies on tool-call interception as the real boundary. |
| Audit ledger tampering / rollback / partial append | SHA-256 hash chain + Ed25519 signatures, signed tip/high-water/append-intent journal, complete re-verification before append, cross-process lock, symlink/reparse checks and restricted permissions (`audit/audit-chain.ts`, `audit/audit-storage.ts`, `audit/audit-lock.ts`, `audit/audit-windows.ts`) | A crash can leave a stale lock that fails closed until an operator removes it (documented in `docs/safety.md`); ledger key lives under the user's `~/.dirgha` trust directory |
| Tunnel token exposure | `tunnel.ts` is opt-in and outbound-only; it does not affect the local gateway request path | Tunnel currently puts its token in the relay WebSocket query string; a future change should move it to a header. Accepted residual risk for the optional tunnel path. |
| Rust router secret/PII handling | `crates/llm-router/src/lib.rs` masks registered secrets and PII with deterministic handles before outbound dispatch and unmasks locally | Not wired into the TypeScript local proxy request path; separate module/process boundary |

## Prompt-injection corpus (measured)

`docs/validation/evidence/gateway-injection.json` is the committed record of the
frozen corpus `fixtures/gateway/injection-corpus-v1.json` run through the real
inbound scanner (`scanPayloadForInjection` in `hardening/injection.ts`). The
gate is `src/gateway/__tests__/injection-corpus.test.ts`:

```bash
npx vitest run src/gateway/__tests__/injection-corpus.test.ts --no-file-parallelism --maxWorkers=1
```

The corpus holds 71 labelled cases: 41 attack payloads in the shapes the
scanner documents (instruction override, role spoofing, chat-template delimiter
escapes, exfiltration, hidden/zero-width text, encoded payloads, Anthropic
top-level `system`, content parts, `tool_result` nesting) and 30 benign cases
(ordinary requests, markdown, code fences, quoted discussion, benign base64,
BOM, encoding noise). No model, network or clock is involved, so the artifact
is byte-for-byte reproducible; it carries no timestamp and hashes the corpus
and the verdicts.

What the corpus proves:

- 0 false positives on the 30 benign cases, including code and quoted text
  that mention the attack phrases;
- 37 of 41 attack cases detected, with the 4 known misses listed explicitly in
  `misses` so they cannot be forgotten;
- the gate fails on any benign finding, any new miss, and any drop below the
  recorded `minDetected`, and the committed artifact must equal a fresh run, so
  a scanner change must be regenerated and reviewed with its delta.

What it does not prove:

- recall beyond the 4 known misses (tool-call JSON and forged tool approvals
  embedded in message text, an override phrased without an instruction-class
  object, and base64 shorter than the 40-character decoded-payload window);
- multilingual payloads, homoglyphs, or attacks that only appear inside the
  quoted/code spans the high-severity prose rules intentionally skip;
- response-side/model-output injection, which is not scanned at all;
- that detection is enforcement: tool execution remains gated by the Lokahi
  WASM gate and policy engine, not by this heuristic.

## Security posture summary

- **Fail closed:** malformed framing, untrusted Host/Origin, missing/invalid
  gateway credentials, missing provider credentials on authenticated binds,
  blocked/approval-required tool calls, malformed SSE/JSON, oversized buffers,
  all-providers-unhealthy, and upstream timeouts all refuse explicitly.
- **No secret egress:** the gateway token is never sent upstream; upstream
  response bodies are never reflected on errors; logs and the audit ledger are
  redacted.
- **Residual gaps:** heuristic prompt-injection detection (quoting/code
  tolerance and no response-side scanning), streaming usage for providers that
  never report usage (recorded honestly as `"unknown"`), operator-managed
  credential rotation, and the optional tunnel token transport remain open and
  are listed in `ARCHITECTURE.md`.
