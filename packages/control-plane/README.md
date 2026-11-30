# @dirgha/control-plane

Self-hostable Dirgha Control Plane API: real accounts and sessions, workspaces,
LOKAHI policy manifests signed with Ed25519, the 45-second S2 human approval
queue, an offline-verifiable trace ledger, Arniko release evidence ingest, and
the zero-key demo endpoint that powers `dirgha login` / `dirgha demo`.

It listens on `127.0.0.1:4100` by default, stores everything in one SQLite file
through `node:sqlite`, and has **no npm dependencies** — Node 22+ built-ins only.

## Run it

```bash
cd packages/control-plane
cp .env.example .env          # then set DIRGHA_MASTER_KEY
npm run dev                   # node --env-file-if-exists=.env src/server.ts
```

```bash
npm test                      # node --test test/*.test.ts
npm run typecheck             # tsc --noEmit
```

`node --test` runs the TypeScript directly (Node ≥ 22.6 strips types), so there
is no build step and no `dist/` to keep in sync.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4100` | Listen port. |
| `HOST` | `127.0.0.1` | Bind address. Keep it loopback for a local install. |
| `DIRGHA_DB_PATH` | `data/control-plane.sqlite` | SQLite file. WAL mode, foreign keys on. |
| `DIRGHA_MASTER_KEY` | *(none)* | AES-256-GCM key that encrypts workspace Ed25519 private keys at rest. Accepts 64 hex chars or base64 for 32 bytes; any other string is SHA-256 derived. **Without it, policy signing refuses with `503 master_key_unconfigured`.** |
| `CORS_ORIGIN` | `http://localhost:5173` | The one origin allowed to call with credentials. |
| `DIRGHA_SESSION_TTL_HOURS` | `168` | Session lifetime. |
| `DIRGHA_APPROVAL_TTL_SECONDS` | `45` | Default S2 approval window (Ahimsa "silence = refusal"). |
| `DIRGHA_SECURE_COOKIES` | `0` | Set to `1` behind TLS. |
| `DIRGHA_CLI_ROOT` | inferred | Where `POST /api/v1/demo/run` finds a built `bin/dirgha.mjs`. Point it at your checkout. |
| `STATIC_DIR` | *(none)* | A built `dirgha-web/dist`. Served at `/` with SPA fallback; unset means the API serves no files, exactly as before. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | *(none)* | GitHub OAuth app. Both halves are required before `github` appears in `/api/v1/auth/providers`. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(none)* | Google OAuth client, same both-or-neither rule. |
| `OAUTH_REDIRECT_BASE` | the request origin | Public origin used to build callback URLs, e.g. `https://console.example.com`. Set it behind a reverse proxy or TLS terminator. |
| `OAUTH_SUCCESS_PATH` | `/` when `STATIC_DIR` is set, else `/api/v1/auth/me` | Where a successful callback sends the browser. A per-attempt `?redirect=/path` overrides it; off-site values are ignored. |
| `OAUTH_STATE_TTL_SECONDS` | `600` | Lifetime of one sign-in attempt's `state`. |
| `RESEND_API_KEY` | *(none)* | Enables the lead confirmation email. Unset means the send is skipped and recorded as skipped on the row. |
| `RESEND_FROM` | `Dirgha <hello@dirgha.ai>` | Sender address for that confirmation. |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Where `/api/v1/local/models` looks for Ollama. |
| `LLAMA_SERVER_BASE_URLS` | `http://127.0.0.1:8080,http://127.0.0.1:8081` | comma-separated llama-server roots. |
| `VLLM_BASE_URL` | `http://127.0.0.1:8000` | vLLM root. |
| `LOCAL_MODEL_PROBE_TIMEOUT_MS` | `250` | Hard per-provider deadline for that probe. |

`DIRGHA_CP_DEBUG=1` logs a request line per call to stderr.

**Credentials come from the environment only.** Nothing here reads a `.env` from
disk at runtime, and no credential is ever committed. On the Windows build host
there is no WSL distribution and no `/root` mount, so a path such as
`/root/dirgha-ai/.env` is unreachable there — the OAuth and Resend settings are
supplied as environment variables (`.env` via `node --env-file-if-exists`, or
your shell, or the container's `environment:` block).

Provider endpoints and the Resend host are also overridable
(`GITHUB_OAUTH_AUTHORIZE_URL`, `GITHUB_OAUTH_TOKEN_URL`, `GITHUB_API_BASE`,
`GOOGLE_OAUTH_AUTHORIZE_URL`, `GOOGLE_OAUTH_TOKEN_URL`, `GOOGLE_API_BASE`,
`RESEND_API_BASE`). The suite uses that to run the whole OAuth flow against a
local stand-in provider over real HTTP.

## Endpoints

Auth is either the `dirgha_session` HttpOnly cookie plus the `x-dirgha-csrf`
header (returned by register/login) or `Authorization: Bearer drg_live_…`.
Roles: `owner` > `admin` > `approver` > `viewer`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/api/v1/health` | — | Liveness. |
| POST | `/api/v1/auth/register` | — | Create a user, start a session, return the CSRF token. |
| POST | `/api/v1/auth/login` | — | Start a session. |
| POST | `/api/v1/auth/logout` | session | Revoke the session. |
| GET | `/api/v1/auth/me` | any | The caller plus their workspaces. |
| GET | `/api/v1/workspaces` | any | Workspaces the caller belongs to. |
| POST | `/api/v1/workspaces` | session | Create a workspace (caller becomes owner). |
| GET | `/api/v1/workspaces/:id/members` | viewer | Membership list. |
| POST | `/api/v1/workspaces/:id/members` | admin | Add a member. |
| POST | `/api/v1/tokens` | admin | Mint a `drg_live_…` token, shown once. |
| GET | `/api/v1/workspaces/:id/tokens` | admin | Token metadata (never the hash). |
| DELETE | `/api/v1/workspaces/:id/tokens/:tokenId` | admin | Revoke a token. |
| GET | `/api/v1/policies?workspaceId=` | viewer | Policy manifests plus the three starter packs. |
| POST | `/api/v1/policies` | admin | Create from a starter pack or a supplied manifest. |
| GET | `/api/v1/policies/:id` | viewer | One policy. |
| POST | `/api/v1/policies/:id/sign` | admin | RFC 8785 + Ed25519 sign with the workspace key. |
| GET | `/api/v1/policies/:id/export` | viewer | Signed manifest + `/etc/dirgha/policy.json` lock. |
| POST | `/api/v1/approvals` | approver | Intake an ESCALATE from the CLI or gateway. |
| GET | `/api/v1/approvals?workspaceId=&status=` | viewer | Queue with `secondsRemaining`. |
| POST | `/api/v1/approvals/:id/decide` | approver | Approve or refuse inside the window; `410` after it. |
| GET | `/api/v1/events?workspaceId=` | any | Server-Sent Events for the console. |
| POST | `/api/v1/traces/ingest` | approver | Store a trace bundle, with a real verification result. |
| POST | `/api/v1/traces/verify` | any | Verify an uploaded bundle offline. |
| GET | `/api/v1/traces?workspaceId=` | viewer | Ledger with valid/invalid counts. |
| GET | `/api/v1/traces/:id` | viewer | One bundle with entries and public key. |
| POST | `/api/v1/scans/ingest` | approver | SARIF / CycloneDX / arniko JSON / OpenVEX / CSAF. |
| GET | `/api/v1/scans?workspaceId=` | viewer | Findings grouped by the six evidence states. |
| GET | `/api/v1/scans/:id` | viewer | One scan plus its downloadable evidence bundle. |
| POST | `/api/v1/demo/run` | any | Run the real zero-key proof and store its trace. |
| GET | `/api/v1/auth/providers` | — | Which sign-in methods are configured: `{ github, google, password: true }`. |
| GET | `/api/auth/github` | — | Start GitHub sign-in (PKCE, single-use `state`). |
| GET | `/api/auth/google` | — | Start Google sign-in. |
| GET | `/api/auth/callback/github` | — | GitHub callback; verifies `state`, links the identity, issues the cookie session. |
| GET | `/api/auth/callback/google` | — | Google callback, same contract. |
| POST | `/api/v1/leads` | — | Lead capture, idempotent per `(email, source)`. |
| GET | `/api/v1/local/models` | — | Discover Ollama / llama-server / vLLM on loopback. |

## From the CLI

```bash
node bin/dirgha.mjs login --url http://127.0.0.1:4100 --token drg_live_…
node bin/dirgha.mjs demo          # zero-key, works offline, exits 0
```

`dirgha demo` needs no account and no network: it signs an ephemeral LOKAHI
manifest, runs real allow/refuse/escalate decisions through the policy engine
and the WASM gate, writes a hash-chained trace, verifies it, and proves a
tampered copy fails.

## Design notes

- **Passwords**: `scrypt` (N=16384, r=8, p=1, 64-byte key) with a per-user salt,
  stored as `scrypt$N$r$p$salt$hash`, compared with `timingSafeEqual`.
- **Tokens and sessions**: only SHA-256 hashes are stored. The plaintext token
  exists exactly once, in the mint response.
- **CSRF**: double-submit. The readable `dirgha_csrf` cookie and the
  `x-dirgha-csrf` header must match each other *and* the hash stored on the
  session row. Bearer-token callers are exempt (no ambient credential).
- **Signing keys**: one Ed25519 keypair per workspace, private key encrypted
  with AES-256-GCM under `DIRGHA_MASTER_KEY`. Signatures use the same wire
  format as `dirgha policy sign`: `ed25519:<base64>` over RFC 8785 canonical
  JSON, plus `signer_key_fingerprint`.
- **Traces**: SHA-256 hash chain over canonical entries, Ed25519 signature over
  the chain head. Editing an entry breaks the chain; recomputing the chain
  cannot forge the signature. Bundles produced offline by the CLI verify here,
  and bundles ingested here verify offline.
- **Approvals**: fail-closed at 45 seconds. A decision is itself Ed25519-signed,
  so an auditor can verify who approved exactly which action digest.
- **OAuth**: authorisation-code flow with PKCE (S256) for both providers — never
  the implicit flow. A 32-byte `state` is minted per attempt, only its SHA-256 is
  stored, it is consumed atomically (a replay fails) and it is pinned to the
  browser by a short-lived `HttpOnly` `dirgha_oauth` cookie. A successful
  callback issues the session through the same `issueSession` path as password
  login, so cookies, CSRF and `dirgha_session` semantics are identical.
- **Account linking**: an identity is `(provider, provider_user_id)`, unique per
  provider. Sign-in matches the identity first, then attaches to an existing
  account with the same *provider-verified* email, and only then creates a new
  account. An unverified address from either provider is refused with `403
  oauth_email_unverified` — it never creates a row. Accounts created this way
  carry a non-verifying password hash, so no password can authenticate them.
- **Leads**: one row per `(email, source)` through a unique constraint, so a
  double submit returns the original row (`200`, `duplicate: true`) instead of a
  second insert. The Resend confirmation is best-effort: a failure is recorded
  on the row (`confirmation: "failed"`, reason) and never fails the request.
- **Local model discovery**: every target is probed in parallel under one hard
  deadline (`250ms` by default), and only model identifiers come back. Nothing
  is proxied and nothing else is read.

## Seats and invitations

A workspace's seat limit is data, not a constant in code: `workspace_plans.seats`,
written from the plan entitlement when the plan row is created or upgraded, and
enforced against `COUNT(workspace_members)` plus live pending invites. An
invitation past the limit is refused with `409 seat_limit_reached` carrying
`{limit, used, pending}`.

| Plan | Seats |
| --- | --- |
| `community` | 5 |
| `pilot` | 10 |
| `team` | 25 |
| `enterprise` | effectively unlimited (a 1,000,000-seat cap) |

Those figures are `seatLimitForPlan` in `src/workspaces/seats.ts`, the one place
an entitlement is stated. Changing a tier is a one-line change there plus a
migration for plan rows already written; an unknown plan falls back to the
community entitlement rather than to unlimited.

Invitations are single-use, per email and role, hashed at rest, and expire
(default 7 days). `POST /api/v1/auth/accept-invite` attaches the existing
account for that email rather than creating a duplicate, grants the role without
lowering a higher one, and issues a session. The wire contract for all of it is
`TEAM_CONTRACT.md`.

## On-prem container

```bash
cd packages/control-plane
DIRGHA_MASTER_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n') \
  docker compose -f docker-compose.onprem.yml up -d --build
```

`Dockerfile.console` is a two-stage `node:22-alpine` build: a build stage that
loads the whole module graph and fails fast, then a runtime stage that runs as
the unprivileged `node` user with the SQLite file on a named volume at `/data`.
The compose file publishes `4100`, mounts `dirgha-data:/data`, sets
`DIRGHA_DB_PATH=/data/dirgha.db`, and passes `DIRGHA_MASTER_KEY`,
`RESEND_API_KEY` and the OAuth variables through from the environment — no
secret value is written into either file. Serve the console by mounting a built
`dirgha-web/dist` and setting `STATIC_DIR` to it.

## Contract delta

Everything below is **new**. No existing endpoint's request or response shape
changed in this slice, so this block is purely additive — paste it into
`dirgha-web/src/lib/controlPlaneContract.ts` beside the existing types.

```ts
// ── auth: which sign-in methods exist on this deployment ──────────────────
// GET /api/v1/auth/providers — no auth, no credentials needed.
export interface AuthProvidersResponse {
  github: boolean;
  google: boolean;
  password: true;
}

// OAuth is browser navigation, not fetch: navigate the window to the start
// route. The optional `redirect` must be a same-origin path; anything else is
// ignored and the caller lands on OAUTH_SUCCESS_PATH.
export const oauthStartPath = (
  provider: "github" | "google",
  redirect?: string,
): string =>
  redirect
    ? `/api/auth/${provider}?redirect=${encodeURIComponent(redirect)}`
    : `/api/auth/${provider}`;

// GET — these two paths are fixed and must not be renamed. They 303 back into
// the app with `dirgha_session` (HttpOnly) and `dirgha_csrf` set.
export const oauthCallbackPaths = {
  github: "/api/auth/callback/github",
  google: "/api/auth/callback/google",
} as const;

// ── leads ────────────────────────────────────────────────────────────────
// POST /api/v1/leads — no auth, no CSRF (public marketing endpoint).
export interface LeadRequest {
  email: string;
  /** 1-40 chars of a-z, 0-9, "-" or "_". Idempotency is per (email, source). */
  source: string;
}

export type LeadConfirmation = "sent" | "skipped" | "failed";

export interface LeadDto {
  id: string;
  email: string;
  source: string;
  createdAt: string;
  confirmation: LeadConfirmation;
  confirmationReason: string | null;
}

// 201 first submit, 200 when the pair already existed (duplicate: true),
// 400 invalid email or source, 429 over 5 submissions a minute per client.
export interface LeadResponse {
  lead: LeadDto;
  duplicate: boolean;
}

// ── local model discovery ────────────────────────────────────────────────
// GET /api/v1/local/models — no auth. Read-only: identifiers only, never a
// prompt, a model response or a proxy.
export interface LocalModelEntry {
  id: string;
  name?: string;
}

export interface LocalProviderProbe {
  /** "ollama" | "llama-server" | "vllm" — llama-server appears once per URL. */
  id: string;
  url: string;
  reachable: boolean;
  /** "connection_refused" | "connection_reset" | "timeout" | "network_error"
   *  | "http_<status>" | "invalid_json" | "response_too_large". */
  error?: string;
  models: LocalModelEntry[];
}

// The whole call is bounded: every provider is probed in parallel under a
// 250ms deadline, so this resolves in well under a second even when nothing
// is listening.
export interface LocalModelsResponse {
  probedMs: number;
  providers: LocalProviderProbe[];
}
```
