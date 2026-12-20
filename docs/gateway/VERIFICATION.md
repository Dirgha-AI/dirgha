# Gateway Verification Record

Environment: Linux, Node.js v22.23.5, repo worktree
`/tmp/opencode/work/gw-hardening` (branch `feat/gateway-v3-verification`, base
`44ca1fa`). `node_modules` is a symlink to a complete checkout's
`node_modules` (`/tmp/opencode/work/cli-compact/node_modules`).

## 1. Audit-ledger failing test root cause

The previously reported failure was in
`src/gateway/__tests__/audit-ledger.test.ts` →
`serializes independent appenders into one valid chain`:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module
'/tmp/opencode/work/gw-hardening/node_modules/vite/dist/node/index.js'
```

Root cause: the originally assigned symlink target
`/tmp/opencode/dirgha-latest/node_modules` was incomplete (contained only
`.vite/` and no `vite` package), so the child-process test runner could not
import Vite. This was an environment/link issue, not a nondeterministic test
or a ledger bug. Re-linking `node_modules` to a complete dependency tree made
the test pass deterministically; no assertion was loosened.

## 2. TypeScript check

```bash
cd /tmp/opencode/work/gw-hardening
npx tsc --noEmit -p tsconfig.json
```

Result: exit code 0, no diagnostics.

## 3. Targeted gateway suite

```bash
cd /tmp/opencode/work/gw-hardening
npx vitest run src/gateway --config vitest.config.ts
```

Result (final run after hardening, router, and audit-module extraction):

```
Test Files  7 passed (7)
     Tests  172 passed | 4 skipped (176)
```

Breakdown of the new/updated targeted tests:

```bash
npx vitest run \
  src/gateway/__tests__/security.test.ts \
  src/gateway/__tests__/router.test.ts \
  src/gateway/__tests__/gateway-hardening.test.ts \
  --config vitest.config.ts
```

Result:

```
Test Files  3 passed (3)
     Tests  41 passed (41)
```

What the tests cover:

- `security.test.ts` (18): constant-time token compare, credential extraction
  conflicts, duplicate/conflicting Content-Length/Transfer-Encoding, CRLF/NUL
  header rejection, duplicate security headers, Host/Origin policy, SSRF URL
  and DNS validation, secret redaction.
- `router.test.ts` (9): ordered fallback, 429/5xx failover with failed-response
  destruction, network retry/maxAttempts, no retry on 4xx auth, provider
  cooldown/no-healthy fail-closed, deterministic backoff, URL validation,
  abort handling.
- `gateway-hardening.test.ts` (14): raw-socket framing/smuggling rejection,
  malformed JSON, streaming body limit + split UTF-8 decoding, auth conflicts,
  Host/Origin/CORS negatives, slowloris timeout configuration, unsafe upstream
  URL rejection, DNS-private upstream rejection, sanitized 429/5xx bodies,
  upstream timeout 504, provider fallback integration + no-retry 401,
  concurrent requests, client-disconnect upstream cleanup, signed audit-ledger
  redaction.
- `streaming.test.ts`: added Anthropic and OpenAI tests for multibyte UTF-8
  characters split across upstream chunks.
- Existing audit-ledger, stabilization, tunnel, and streaming tests remain
  green, including the previously failing concurrent-appender test.

## 4. Notes / limitations

- No runtime dependencies were added.
- The optional Rust `llm-router` and `packages/integrations` suites were not
  rebuilt in this pass; this pass focused on `src/gateway/` verification and
  hardening.
- Live network probes are intentionally excluded by the offline Vitest config.
