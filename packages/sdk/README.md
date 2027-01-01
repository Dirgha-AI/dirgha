# @dirgha/sdk

Generated TypeScript client for the Dirgha **control-plane** HTTP API. It
exists so integrators never hand-write `fetch` calls against `/api/v1/...`:
the path/method surface is generated from the server's own OpenAPI document
(`GET /api/v1/openapi.json`, which the server derives from its live route
table), and the hand-written wrapper on top adds base URL, credentials and a
single error model.

## Install

`@dirgha/sdk` is **not published to npm**: `packages/sdk/package.json` is
`private: true` at version 0.1.0, and there is no `dist/` build yet. Use it
from this repository:

```sh
npm install --prefix packages/sdk
```

Requires Node ≥ 22.6 (the package runs directly from TypeScript source).

## Quick start

```ts
import { DirghaClient } from "@dirgha/sdk";

const client = new DirghaClient({
  baseUrl: "http://127.0.0.1:4100",
  auth: { token: process.env.DIRGHA_TOKEN! }, // personal access token
});

const result = await client.ingestDesktopEvidence({
  workspaceId: "ws_1",
  threadId: "thr_1",
  kind: "checkpoint", // "checkpoint" | "browser-proof"
  payload: { step: "init" },
});
console.log(result.item.id); // dev_...

const bundle = await client.exportAuditBundle({ workspaceId: "ws_1", limit: 200 });
console.log(bundle.bundleDigest, bundle.signatureStatus);
```

Every other route is reachable through the raw, generated client:

```ts
const { data, error, response } = await client.api.GET("/api/v1/health", {});
if (!response.ok) { /* error body in `error` */ }
```

Runnable examples: [`examples/desktop-evidence-ingest.ts`](./examples/desktop-evidence-ingest.ts)
and [`examples/audit-export.ts`](./examples/audit-export.ts).

## Authentication

Two modes, matching the control plane's two credentials (see
`GET /api/v1/openapi.json` → `components.securitySchemes`):

| Mode | Option | When to use |
| --- | --- | --- |
| Bearer token | `auth: { token }` | Agents, CLI, backend. Mint with `POST /api/v1/tokens`. |
| Session cookie + CSRF | `auth: { sessionCookie, csrfToken }` | Non-browser contexts holding a login session (`POST /api/v1/auth/login`). On writes the client sends the `dirgha_csrf` cookie **and** the `x-dirgha-csrf` header (the server's double-submit check). |

In a browser you cannot set the `Cookie` header from JS at all: omit
`sessionCookie` and pass `{ credentials: "include" }` so the ambient
`dirgha_session` cookie travels with the request.

## Errors

Every failure is a thrown `DirghaApiError` with a stable shape:

```ts
try { await client.health(); }
catch (err) {
  if (isDirghaApiError(err)) {
    console.log(err.status, err.code, err.message, err.details, err.requestId, err.retryAfter);
  }
  if (isAuthenticationError(err)) {/* 401 / re-login */}
  if (isRateLimited(err)) {/* honour err.retryAfter */}
}
```

`status` is the HTTP status (`0` = transport failure, `code: "network_error"`).
`requestId` is the server's `x-request-id` header — quote it in bug reports.

## Regenerating

```sh
npm run sdk:generate   # rebuild src/generated.ts from the control plane
npm run sdk:check      # CI drift check: fail if committed types are stale
npm --prefix packages/sdk run typecheck
npm --prefix packages/sdk run test
```

`scripts/generate-sdk.mjs` builds the control-plane app in-process (no
server, no port, no database — the same stub approach as
`packages/control-plane/test/openapi.test.ts`), fetches
`GET /api/v1/openapi.json` through the app's own handler, and feeds the
bytes to `openapi-typescript`. Output is deterministic: same routes →
same bytes, which is what makes `--check` meaningful.

## Why `openapi-typescript` + `openapi-fetch`

The task's preference was the standard pair when the registry is reachable
(it is), so that's what shipped: `openapi-typescript` generates the `paths`
types (devDependency — the generated file is committed), `openapi-fetch`
is the runtime (the only runtime dependency). The dependency-light
alternative — a bespoke generator emitting typed wrappers for the ~140
paths — would have been ~700 lines of hand-maintained codegen to replace a
battle-tested tool, and would still have needed a fetch runtime. The pair
future-proofs us: when the server grows per-route request/response
schemas, reintegration is a `npm run sdk:generate` and the `as never` casts
in the wrapper go away.

**One honest limitation, documented in `src/client.ts`:** the current
OpenAPI document is derived from the route table and therefore declares
generic JSON bodies (no `requestBody`/`parameters` per operation). The
generated types still pin every path and method, but wire bodies and query
strings are typed as `Record<string, unknown>` at the wrapper boundary and
narrowed to the server's DTOs by hand (`DesktopEvidenceItem`,
`AuditExportBundle`). That is a *superset check*, not a divergence:
`--check` still fails if a route is added/removed/renamed, because the
path keys themselves are generated.

## Status

- `src/generated.ts` — **generated**, committed, drift-checked.
- `src/client.ts`, `src/errors.ts`, `src/index.ts`, `test/`, `examples/` — hand-written.
- No `dist/` build yet: `main`/`types` point at `src/` (Node ≥ 22.6 type
  stripping). A publishable build (e.g. `tsc` rewrite of relative
  `.ts` imports) is future work; the package is currently `private: true`.
