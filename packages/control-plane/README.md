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

`DIRGHA_CP_DEBUG=1` logs a request line per call to stderr.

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
