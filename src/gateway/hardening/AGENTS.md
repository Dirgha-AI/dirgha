# Gateway hardening (`src/gateway/hardening`)

Purpose: policy modules that close the remaining gateway gaps listed in
`docs/gateway/ARCHITECTURE.md` — inbound prompt-injection scanning on the
OpenAI and Anthropic wires, per-provider named credential maps, model-aware
routing, and streaming token-usage capture. All are small, dependency-free
modules wired into `server.ts` and `upstream-proxy.ts`.

Modules:

- `injection.ts` — scans inbound chat messages (OpenAI `system`/`user`/`tool`
  and Anthropic `system`/`user` content, including content-part arrays and
  `tool_result` text) for instruction overrides, role spoofing, chat-template
  delimiter escapes, exfiltration requests, hidden/zero-width/bidi/tag text,
  and encoded payloads. Returns structured findings
  (`ruleId`, `severity`, `messageIndex`, `role`, redacted `snippet`). Actions:
  `log` (default), `block` (caller returns 400), `sanitise` (strips hidden
  characters and neutralises chat-template delimiters, noting rule ids). High
  severity prose rules ignore matches inside quoted spans, inline code, fenced
  code blocks, and blockquotes to stay tolerant of benign content. Configured
  by `injectionAction` / `DIRGHA_GATEWAY_INJECTION_ACTION`; unknown values fail
  closed at startup.
- `response-injection.ts` — response-side (model-output) scanning. Assistant
  text is wrapped as one assistant message and passed to the inbound scanner,
  so the same rules apply with no second detector. Non-streaming: both wires'
  `content` text/`thinking` blocks (Anthropic) and message
  `content`/`refusal`/legacy `text` (OpenAI). Streaming: text/thinking deltas
  with a 160-character carry window for cross-delta splits, capped at
  1,000,000 scanned characters (reports `truncated` honestly). Actions: `log`
  (default — forward unchanged, rule ids logged, `x-dirgha-response-injection`
  header when headers are still writable) and `block` (non-streaming returns a
  502 gateway refusal with no model text; SSE is destroyed fail-closed).
  Configured by `responseInjectionAction` /
  `DIRGHA_GATEWAY_RESPONSE_INJECTION_ACTION`; unknown values fail closed.
- `credentials.ts` — per-provider named credential maps. Each provider entry
  holds named credentials (`env` or literal `value`, optional `tenants`).
  Selection: explicit `x-dirgha-credential` name (must exist; unknown names
  fail closed), else the `selection` rule (`tenant`, `environment`, `default`,
  or the default `tenant-then-environment-then-default`). Missing selections
  and missing secrets fail closed with `ProviderCredentialError`. Secret values
  are resolved at selection time and never appear in errors, logs, or
  diagnostics. Configured by `credentialMaps` / `DIRGHA_PROVIDER_CREDENTIALS`;
  the environment selector comes from `credentialEnvironment` /
  `DIRGHA_GATEWAY_CREDENTIAL_ENV`.
- `model-routing.ts` — model-aware routing table mapping a requested model id
  to `{ provider, model }` via exact, prefix (longest prefix wins, table order
  breaks ties), and default entries. Unknown models follow the explicit
  `unknownModelPolicy`: `fail` (default, fail closed) or `fallback` to the
  named `fallback` target. Malformed tables and unknown providers fail closed
  at parse/startup. Configured by `modelRouting` / `DIRGHA_MODEL_ROUTING`.
- `stream-usage.ts` — observes parsed SSE events to capture real token counts
  reported by the provider (OpenAI final `usage` chunk from
  `stream_options.include_usage`; Anthropic `message_start` input tokens and
  `message_delta` output tokens). If no usage is reported, counts stay
  `"unknown"`, never zero. `withOpenAIStreamUsageRequest` optionally sets
  `stream_options.include_usage` on outbound OpenAI streams when the gateway
  option `requestStreamUsage` / `DIRGHA_GATEWAY_REQUEST_STREAM_USAGE` is
  enabled (off by default so client-visible streams are unchanged).
- `wire-policy.ts` — per-request proxy policy glue: `ProxyContext`, provider
  route resolution, named-credential selection, injection-policy application,
  refusal recording, and sanitized upstream error mapping/guards. Imported by
  `upstream-proxy.ts` (and re-exported for `server.ts`) to keep the wire
  handlers under the 800-line file budget.

Invariants:

- Never log or store raw prompts or credential values. Findings carry only a
  redacted, escaped, bounded snippet; logs emit rule ids and severity only.
- Fail closed: malformed config JSON, unknown injection actions, unknown
  credential names, missing secrets, unknown models under the default policy,
  unknown route providers, and wire mismatches all refuse explicitly.
- Never guess usage or cost: unreported stream tokens stay `"unknown"`.
- Sanitise mode neutralises structural markers (hidden characters,
  chat-template/role delimiters); it does not rewrite prose. Tool-call
  interception remains the enforcement boundary.

Test command:

```bash
npx vitest run src/gateway --config vitest.config.ts
npx tsc --noEmit -p tsconfig.json
```
