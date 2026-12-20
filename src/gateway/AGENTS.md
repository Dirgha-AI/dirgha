# Gateway module (`src/gateway`)

Purpose: loopback-first reverse proxy that intercepts Anthropic-wire and
OpenAI-wire LLM tool calls and enforces the Lokahi gate/policy engine, with
fail-closed SSE streaming and a signed local audit ledger.

Entry points:
- `server.ts` — `startGatewayServer(options)`; HTTP listener, auth/Host/Origin,
  framing validation, timeouts, wire routing.
- `upstream-proxy.ts` — `handleAnthropicProxy`, `handleOpenAIProxy`,
  `readRequestBody`; upstream status sanitization and tool interception.
- `security.ts` — auth, framing/smuggling checks, Host/Origin, SSRF URL/DNS
  validation, timeout constants.
- `redaction.ts` — secret redaction for logs, errors, and audit entries.
- `router.ts` — `ProviderRouter` ordered provider cascade with health/retry.
- `streaming.ts` — `handleAnthropicSSEStream`, `handleOpenAISSEStream`.
- `interceptor.ts` — `classifyToolCall`, `evaluateInterceptedToolCall`, policy
  engine; re-exports audit APIs.
- `audit/` — signed audit ledger implementation (see `audit/AGENTS.md`).
- `tunnel.ts` — optional outbound relay client (not in the request path).

Invariants:
- Default bind is loopback; non-loopback binds require a gateway token.
- Never forward the gateway token upstream; never log or store raw provider
  keys/Authorization headers in errors or audit records.
- Upstream hosts come only from validated configuration, never request headers.
- Tool calls fail closed: any denied, approval-required, malformed, or
  incomplete tool call is withheld or the stream is destroyed.
- Body limits are enforced before buffering; upstream 4xx/5xx bodies are not
  forwarded to clients.

Test command:
```bash
npx vitest run src/gateway --config vitest.config.ts
npx tsc --noEmit -p tsconfig.json
```
