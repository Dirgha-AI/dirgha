# Dirgha Control Plane — Chat Surface Contract

This is the wire contract for the control-plane chat surface. Every sample frame
below was copied **verbatim** from an actual local smoke run of
`scripts/chat-smoke.mjs` against `node packages/control-plane/src/server.ts`
on `127.0.0.1:4171` (30 Nov 2026). Run logs live in `packages/control-plane/.smoke/`
during development; no secret value appears in any frame.

The rule for this file: **delete nothing from existing shapes — add fields only.**
`status`, `requestId`, `error`, and `reason` are additive.

---

## 1. Authentication and error envelope

Two credentials are accepted:

| Credential | Sent as | CSRF |
| --- | --- | --- |
| Session cookie | `Cookie: dirgha_session=<opaque>; dirgha_csrf=<token>` | **Required** on mutations: `x-dirgha-csrf: <token>` must equal the `dirgha_csrf` cookie and hash to the session's stored `csrfHash`. |
| API token | `Authorization: Bearer drg_...` | Not required (no ambient credential). |

Session cookies are `HttpOnly; SameSite=Lax; Path=/` (plus `Secure` when
`DIRGHA_SECURE_COOKIES=1`). The CSRF cookie is readable JavaScript-side by design.
The same-origin credentialed fetch used by the smoke client is:

```js
fetch('/api/v1/chat/stream', {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'content-type': 'application/json', 'x-dirgha-csrf': csrfFromCookie },
  body: JSON.stringify({ workspaceId, message })
});
```

All non-SSE errors are JSON. `ApiError` serialises as:

```json
{"error":{"code":"invalid_request","message":"Field \"message\" is required","details":{}}}
```

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Missing/invalid field, bad `mode`, malformed JSON |
| 401 | `unauthenticated` | No/invalid session or Bearer token |
| 403 | `forbidden` | Not a workspace member, role too low, or CSRF mismatch |
| 402 | `free_limit_reached` | Free hosted-message quota exhausted; typed body has extra `code`, `retryable`, `requestId` |
| 404 | `not_found` | Unknown thread, message, approval or trace |
| 405 | `method_not_allowed` | Path exists with another method |
| 410 | `gone` | Approval window expired |
| 413 | `payload_too_large` | Body exceeds 8 MB |
| 429 | `rate_limited` | Auth/demo rate limit |
| 503 | `provider_not_configured`, `dirgha_cli_unavailable`, `master_key_unconfigured` | No credential for an explicitly requested provider, CLI/key unavailable |
| 500 | `internal_error` | Unclassified server failure |

An SSE `event: error` frame always carries:

```json
{"code":"provider_unreachable","message":"...","retryable":true,"requestId":"<x-request-id>"}
```

`retryable` is `false` for `invalid_request`, `unauthenticated`, `forbidden`,
`free_limit_reached`, `provider_not_configured` and `model_not_available`; `true`
otherwise. Error messages are redacted for every configured key and BYOK key.

---

## 2. `POST /api/v1/chat/stream`

The primary SSE surface. Auth: session cookie + CSRF, or Bearer. Workspace role
must be `approver` or higher.

### Request body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `workspaceId` | string | yes | ≤120 chars; caller must be a member |
| `message` | string | yes* | ≤8000 chars. *Optional when `mode:"quest"` and a valid `specId` is given (the spec prompt is used). |
| `mode` | `"chat" \| "plan" \| "quest"` | no | Defaults to `"chat"` |
| `specId` | string | no | Required for `mode:"quest"` |
| `agentId` | string | no | Resolved from SQLite; defaults exist |
| `threadId` | string | no | Existing thread or a new one is created |
| `provider` | `"openrouter" \| "openai" \| "anthropic" \| "ollama"` | no | Omitted → server OpenRouter key if configured, else the built-in sovereign engine. Explicit provider without a credential returns **503** before the stream opens and before quota is spent. |
| `apiKey` | string | no | BYOK; user-scoped, exempts quota. Never echoed. |
| `model` | string | no | With the server OpenRouter key, clamped to the callable free allowlist; invalid env overrides fall back to `nvidia/nemotron-3.5-lightning:free`. |
| `hostTarget` | string | no | Ollama base URL. `/api/tags` is probed to verify the model exists before streaming. |
| `engine` | `"opencode"` | no | Forces the embedded OpenCode bridge; otherwise coding prompts use it when healthy. |

### Pre-stream responses (no SSE opened)

- `200` + SSE headers when the turn starts.
- `402` JSON when quota is blocked:

```json
{"error":"free_limit_reached","used":10,"limit":10,"message":"Free hosted limit reached (10/10 messages). Upgrade your workspace in Billing, connect your own API key / local Ollama, or self-host free under Apache-2.0.","code":"free_limit_reached","retryable":false,"requestId":"<uuid>"}
```

- `503` JSON `{ "error": { "code": "provider_not_configured", ... } }` when an
  explicit provider has no credential.

### SSE response headers (actual smoke response)

```http
HTTP/1.1 200
content-type: text/event-stream; charset=utf-8
cache-control: no-cache
connection: keep-alive
x-accel-buffering: no
transfer-encoding: chunked
x-request-id: 03bb2fb3-5bff-48db-8ace-b39c6a389141
x-content-type-options: nosniff
x-frame-options: DENY
referrer-policy: no-referrer
```

Headers are flushed before the first event and every frame is written uncorked
immediately. A client `AbortController` aborts the upstream fetch and closes the
stream cleanly; the server never leaves a half-open response.

Frame syntax is exactly `event: <name>\ndata: <json>\n\n`. `done` is terminal;
an `error` frame before a successful `done` is advisory only in the OpenCode
fallback case (see below).

### Event catalogue

#### `memory_recalled` — first frame of every turn

Wire: `event: memory_recalled\ndata: {"count":<n>,"memories":[...]}\n\n`

Actual frame (conversational smoke run):

```
event: memory_recalled
data: {"count":0,"memories":[]}
```

Each memory is `{ id, category, content, pinned }`.

#### `tool_start`

Wire: `event: tool_start\ndata: {"id":"tool_…","name":"<tool>","args":{…},"decision":"ALLOW|REFUSE|DENY"}\n\n`

Actual frame:

```
event: tool_start
data: {"id":"tool_61e1d500648ecf715e15b977","name":"list_files","args":{"workspaceId":"ws_549e2079de0a9f88c3ef68a5"},"decision":"ALLOW"}
```

#### `tool_end`

Wire: `event: tool_end\ndata: {"id":"tool_…","name":"<tool>","ok":true|false,"summary":"…","filesChanged":[…]?}\n\n`

Actual frame:

```
event: tool_end
data: {"id":"tool_61e1d500648ecf715e15b977","name":"list_files","ok":true,"summary":"4 file(s) in the workspace","filesChanged":["app.js","index.html","README.md","styles.css"]}
```

OpenCode failure variant (defined in `src/chat/stream.ts`; a live OpenCode
server was **not** available locally, so this payload was verified by code
inspection and the typed-error tests rather than an end-to-end smoke run):

```
event: tool_end
data: {"id":"tool_<id>","name":"opencode","ok":false,"reason":"opencode_unavailable","summary":"<redacted reason>"}
```

It is always followed by a typed `event: error` with `code:"opencode_unavailable"`
before any direct-provider tokens are streamed.

#### `token`

Wire: `event: token\ndata: {"text":"<delta>"}\n\n`

Actual frame from the test-only stub-provider smoke run (`SMOKE_STUB=1`):

```
event: token
data: {"text":"A real token from the "}
```

A zero-key conversational turn also streams real tokens, from the built-in
sovereign engine, e.g. `{"text":"sandbox. "}`. The `done.model` field tells the
client which produced them (`sovereign/builtin` vs a real provider model ID).

#### `trace`

Wire: `event: trace\ndata: {"id":"trc_…","action":"<subject>","decision":"ALLOW|REFUSE|INFO","hash":"<sha256>"}\n\n`

Actual frame:

```
event: trace
data: {"id":"trc_7929b0c97a84fc1962c81a15","action":"chat.stream","decision":"INFO","hash":"568118dcaf744d1def1192c773b0500e5ec09a793a10bd52220e7af1c474eb48"}
```

#### `file_change`

Wire: `event: file_change\ndata: {"path":"…","sha256":"…","diff":"<unified diff>","status":"modified|deleted"?}\n\n`

Actual frame (diff copied verbatim; the full unified diff is part of the payload):

```
event: file_change
data: {"path":"index.html","sha256":"3e34c732b308f60d3fe1b6048141e62916da257b307ff5c70fbdef23ea66b279","diff":"--- a/index.html\n+++ b/index.html\n@@ -1,18 +1,28 @@\n <!DOCTYPE html>\n <html lang=\"en\">\n <head>\n-  <meta charset=\"utf-8\" />\n-  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n-  <title>Dirgha Workspace</title>\n-  <link rel=\"stylesheet\" href=\"styles.css\" />\n+<meta charset=\"utf-8\" />\n+<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\" />\n+<title>Todo With HTML And CSS</title>\n+<link rel=\"stylesheet\" href=\"styles.css\" />\n </head>\n <body>\n-  <main class=\"card\">\n-    <span class=\"kicker\">your workspace</span>\n-    <h1 id=\"headline\">Hello from your sandbox</h1>\n-    <p id=\"subtitle\">Edit these files on the left, or ask the agent to build something. The preview updates the moment you save.</p>\n-    <button id=\"action\" type=\"button\">Change the headline</button>\n-  </main>\n-  <script src=\"app.js\"></script>\n+<main class=\"wrap\">\n+  <span class=\"kicker\">interactive artifact</span>\n+  <h1>Todo With HTML And CSS</h1>\n+  <p class=\"sub\">A real, editable project. Changes are saved to your workspace and shown in the Diff tab.</p>\n+  <form id=\"form\">\n+    <input id=\"name\" placeholder=\"What needs doing?\" required />\n+    <input id=\"amount\" type=\"number\" min=\"0\" step=\"0.01\" placeholder=\"Estimate (hours)\" />\n+    <button type=\"submit\">Add</button>\n+  </form>\n+  <div class=\"stats\">\n+    <div class=\"stat\"><span>Estimated hours</span><b id=\"total\">0.00</b></div>\n+    <div class=\"stat\"><span>Tasks</span><b id=\"count\">0</b></div>\n+    <div class=\"stat\"><span>Done</span><b id=\"done\">0</b></div>\n+  </div>\n+  <ul id=\"list\"></ul>\n+</main>\n+<script src=\"app.js\"></script>\n </body>\n </html>\n"}
```

#### `artifact`

Wire: `event: artifact\ndata: {"id":"art_…","title":"…","format":"html","content":"index.html","language":"html"}\n\n`

Actual frame:

```
event: artifact
data: {"id":"art_4fec071e06551d48472e73e4","title":"Todo With HTML And CSS","format":"html","content":"index.html","language":"html"}
```

#### `memory_saved`

Wire: `event: memory_saved\ndata: {"memory":{…},"traceId":"trc_…"}\n\n`

Actual frame:

```
event: memory_saved
data: {"memory":{"id":"mem_4e4f8a947e5d285c90e25299","workspaceId":"ws_95ca7e72053950bff33d5ceb","agentId":"agt_79bcc353fc881e60d0e5bf03","scope":"workspace","category":"fact","content":"our stack is TypeScript","sourceThreadId":"thr_90de6b62b516ce5be14da4b7","pinned":false,"createdAt":"2026-11-30T07:39:06.774Z","updatedAt":"2026-11-30T07:39:06.774Z"},"traceId":"trc_65cb688b95e27abfc8caa969"}
```

#### `error`

Wire: `event: error\ndata: {"code":"…","message":"…","retryable":true|false,"requestId":"<uuid>"}\n\n`

Actual frame from the failing test-only stub provider (`SMOKE_STUB_FAIL=1`):

```
event: error
data: {"code":"provider_unreachable","message":"ollama returned HTTP 500: {\"error\":\"stub provider failure\"}","retryable":true,"requestId":"00e22a8a-a143-4751-9f6d-48b600dbe44b"}
```

An unhandled throw after headers are sent always produces this frame followed by
a terminal `done` with `status:"error"` — never an empty 200.

#### `done` — terminal frame

Wire: `event: done\ndata: {"status":"completed|error",…}\n\n`

Actual successful frame:

```
event: done
data: {"status":"completed","requestId":"03bb2fb3-5bff-48db-8ace-b39c6a389141","messageId":"msg_3f63088e0f5b251c78f29b2e","threadId":"thr_7b5622c768093553ab9ee93b","agentId":"agt_5c878f8c42212dbaf7e92c91","agentName":"Dirgha Engineer","recalledMemories":[],"savedMemories":[],"runId":"run_ab831a97d7e161ea030e81f4","mode":"chat","engine":"direct","filesChanged":[],"model":"sovereign/builtin","quota":{"used":1,"limit":10,"plan":"community"}}
```

Actual error-terminal frame (same request as the `error` sample above):

```
event: done
data: {"status":"error","requestId":"00e22a8a-a143-4751-9f6d-48b600dbe44b","error":{"code":"provider_unreachable","message":"ollama returned HTTP 500: {\"error\":\"stub provider failure\"}","retryable":true,"requestId":"00e22a8a-a143-4751-9f6d-48b600dbe44b"},"messageId":"msg_ec1eeadd4a28a5652ebcb9bc","threadId":"thr_94693e57df874bffa2195e02","agentId":"agt_eb93ad8df9884e42252f15a6","agentName":"Dirgha Engineer","recalledMemories":[],"savedMemories":[],"runId":"run_4f4895e8ea056f55d1147d54","mode":"chat","engine":"direct","filesChanged":[],"model":"sovereign/builtin","quota":{"used":0,"limit":10,"plan":"community"}}
```

`done` fields: `status`, `requestId`, optional `error` (on error), `messageId`,
`threadId`, `agentId`, `agentName`, `recalledMemories`, `savedMemories`, optional
`runId` (completed only), `mode`, `engine`, optional `opencodeSessionId`, optional
`specId`, `filesChanged`, `model`, `quota` (`used`, `limit`, `plan`).

---

## 3. `POST /api/v1/chat` (non-streaming turn)

Auth: session cookie + CSRF, or Bearer; workspace role `approver`+.

Request body adds the same provider fields as `/chat/stream`; `provider` here may
also be `"dirgha-cli"`. `history` may contain up to 8 `{role,content}` entries.

Successful response — `201`:

```json
{
  "reply": "string",
  "mode": "dirgha-cli | byok-llm",
  "model": "dirgha-cli/demo | dirgha-cli/artifact | <model id>",
  "latencyMs": 0,
  "gateMs": 0,
  "toolEvents": [{"tool":"string","target":"string","verdict":"ALLOW|REFUSE|ESCALATE|INFO","ruleId":"string","reason":"string","latencyMs":0,"approvalId":"string?"}],
  "artifact": {"title":"string","kind":"html|code","language":"string","code":"string"},
  "traceId": "trc_…",
  "approvalId": "apv_… (optional)",
  "verification": {"valid":true,"reason":null},
  "quota": {"used":0,"limit":10,"plan":"community"}
}
```

Quota-blocked response — `402`, same typed body as `/chat/stream`. Provider
failures are `502` with `model_provider_unreachable` / `model_provider_error`;
the real CLI being unavailable is `503 dirgha_cli_unavailable`.

---

## 4. `GET /api/v1/chat/quota`

Auth: identity only (cookie or Bearer). Query: `workspaceId`.

`200`:

```json
{"used":0,"limit":10,"remaining":10,"paid":false,"plan":"community"}
```

Paid workspaces report `used:0`, `remaining:10`, `paid:true`. Errors: `401`,
`403`, `400` if `workspaceId` is missing.

---

## 5. Thread and message CRUD (durable chat history)

These live in the agents slice and back the same SQLite rows written by
`/api/v1/chat/stream`.

### `GET /api/v1/workspaces/:wid/threads`

Auth: identity + role `viewer`+. `200` → `{"threads":[ThreadDto]}`.

`ThreadDto` = `{ id, workspaceId, agentId, title, status, createdAt, updatedAt, messageCount }`.

### `POST /api/v1/workspaces/:wid/threads`

Auth: identity + CSRF + role `approver`+. Body `{ "agentId"?: string, "title"?: string }`.
`201` → `{"thread":ThreadDto}`.

### `DELETE /api/v1/workspaces/:wid/threads/:tid`

Auth: identity + CSRF + role `approver`+. `200` → `{"ok":true}`; `404` when absent.

### `GET /api/v1/workspaces/:wid/threads/:tid/messages`

Auth: identity + role `viewer`+. `200` → `{"thread":ThreadDto,"messages":[MessageDto]}`
(max 200 messages).

`MessageDto` = `{ id, threadId, workspaceId, role, content, toolCalls, artifacts,
recalledMemoryIds, traceId, model, createdAt }`.

---

## 6. Approval decide

### `POST /api/v1/approvals/:id/decide`

Auth: identity + CSRF + workspace role `approver`+.

Request:

```json
{"decision":"approve|refuse","note":"optional string"}
```

`200`:

```json
{"approval":{
  "id":"apv_…","workspaceId":"ws_…","tool":"git.push","action":"execute",
  "target":"origin/main (proposed)","input":{},"hostDigest":"sha256…",
  "ruleId":"require.human_approval_45s","ttlSeconds":45,
  "requestedAt":"ISO","expiresAt":"ISO","status":"approved|refused|expired",
  "decidedAt":"ISO|null","decidedBy":"usr_…|null","decisionNote":"string|null",
  "decisionSignature":"base64|null","secondsRemaining":0
}}
```

Errors: `400 invalid_request` (bad `decision`), `404 not_found`, `403 forbidden`,
`410 gone` with `{"error":{"code":"gone",...,"details":{"approvalId":"…","status":"expired"}}}`.

---

## 7. Trace fetch

### `GET /api/v1/traces?workspaceId=<id>`

Auth: identity + role `viewer`+. `200`:

```json
{
  "traces":[TraceDto],
  "counts":{"total":0,"valid":0,"invalid":0}
}
```

`TraceDto` = `{ id, workspaceId, source, traceId, entryCount, chainHead,
signerFingerprint, valid, verificationReason, createdAt, publicKeyPem, entries,
document }`. `document` is the exact RFC 8785 canonical signed bundle.

### `GET /api/v1/traces/:id`

Auth: identity + role `viewer`+. `200` → `{"trace":TraceDto}`; `404 not_found`.

### `POST /api/v1/traces/verify` and `POST /api/v1/traces/ingest`

Auth: identity + CSRF + workspace role. Both return the verifier's result:
`{"valid":true|false,"reason":null|"string", ...}`. Ingest stores the bundle with
`valid:false` rather than dropping a tampered trace.

---

## 8. Verification evidence

| Check | Result |
| --- | --- |
| `scripts/chat-smoke.mjs`, no keys configured | HTTP 200, all headers correct, `token` frames present after the fix (before the fix: **zero token frames**) |
| `SMOKE_STUB=1` | Real provider model id `stub-model:latest` in `done.model`; provider was actually called |
| `SMOKE_STUB_FAIL=1` | Typed `error` + `done.status:"error"`; no secret echoed |
| `npm run test:control-plane` | 4 new chat-stream tests plus the existing suite |
| `npm run typecheck`, `npm run build` | green |

Provider configuration state during the smoke run (names only; no values read):
`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_DEFAULT_MODEL`,
`OPENROUTER_FALLBACK_MODEL`, `OPENCODE_BASE_URL`, `OPENCODE_SERVER_USERNAME`,
`OPENCODE_SERVER_PASSWORD`, `OLLAMA_BASE_URL` — **all not configured**. The
server therefore reached no hosted provider; its `done.model` was
`sovereign/builtin`, which is direct evidence for the reachable-provider root
cause described in the handoff.
