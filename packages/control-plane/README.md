# @dirgha/control-plane

Self-hostable Dirgha Control Plane API: real accounts and sessions, workspaces,
Lokahi policy manifests signed with Ed25519, the 45-second S2 human approval
queue, an offline-verifiable trace ledger, Arniko release evidence ingest, and
the zero-key demo endpoint that powers `dirgha login` / `dirgha demo`.

It listens on `127.0.0.1:4100` by default and stores everything in one SQLite
file through `node:sqlite`. Every runtime dependency is pinned and listed in
`THIRD_PARTY_NOTICES.md`; there is exactly one: **`marked` 18.4.0** (MIT), used
to turn a pilot SOW's Markdown snapshot into HTML. Everything else is a Node 22+
built-in.

## Run it

```bash
cd packages/control-plane
npm ci --ignore-scripts       # one pinned dependency: marked 18.4.0
cp .env.example .env          # then set DIRGHA_MASTER_KEY
npm run dev                   # node --env-file-if-exists=.env src/server.ts
```

```bash
npm test                      # node --test "test/**/*.test.ts"
npm run test:shard -- --shard=1/8 --list   # one deterministic CI shard (or run it)
npm run test:shard -- --verify             # partition invariants (no gaps/dupes)
npm run test:security         # security-critical suites gated by CI
npm run typecheck             # tsc --noEmit
```

`node --test` runs the TypeScript directly (Node ≥ 22.6 strips types), so there
is no build step and no `dist/` to keep in sync.

`test:security` covers the suites the `control-plane-security-tests` CI job
runs: approval quorum and approver tickets (`approval-quorum.test.ts`,
`approval-quorum-ticket.test.ts`), session step-up and the injected step-up
verifier (`approval-step-up.test.ts`, `approval-stepup-verifier.test.ts`),
failed-login lockout (`auth-lockout.test.ts`), persisted rate limits
(`rate-limit-retention.test.ts`) and retention coverage
(`retention-coverage.test.ts`). The `control-plane-runner-tests` job gates
`runner-crash-recovery.test.ts` (`test:runner`), `slo.test.ts` and
`observability.test.ts`. The full `npm test` glob also runs in CI: the
`control-plane-full-suite` job runs 8 deterministic shards via
`scripts/run-test-shards.mjs`, and
`scripts/__tests__/ci-control-plane-full-suite.test.mjs` fails if any
`test/**/*.test.ts` file is not covered by exactly one shard.
`scripts/__tests__/ci-control-plane-security-gate.test.mjs` pins the ten
security-critical files to their dedicated jobs.

Three slices — ACP (`acp.test.ts`), the zero-key demo (`demo.test.ts`) and the
full chain (`e2e.test.ts`) — run the real CLI engine from the repository's
`dist/`. Their harness (`test/built-cli.ts`) builds that artifact with the
repository's own `npm run build` when it is missing, serialised across the
parallel test files, so a package-only checkout is self-contained. Only where
building is genuinely impossible do those tests skip, and then only with the
machine-readable reason `needs_built_cli`; `test/skip-allowlist.test.ts`
fails the suite if any test skips for a reason outside that allow-list. A
release run should therefore report the exact pass/fail/skip counts from the
summary — skips are counted separately, never silently absorbed into passes.

## Postgres store (opt-in)

SQLite is the default and needs no configuration. To use Postgres instead, set
`DIRGHA_DATABASE_URL` to a `postgres://` DSN and start the server as usual:

```bash
DIRGHA_DATABASE_URL=postgres://dirgha:password@db.internal:5432/dirgha \
  npm start
```

- The same forward-only migrations in `src/db/schema.ts` run at startup, tracked
  in `dirgha_schema_migrations`; the Postgres schema is translated from the same
  array, not maintained as a second copy.
- An unreachable database is a named startup error (exit `78`). There is no
  silent fallback to SQLite. Migrations run at startup under an advisory lock;
  a single dispatch is capped by the connect timeout, attempts and
  `DIRGHA_POSTGRES_STATEMENT_TIMEOUT_MS` (plus 5 s), so raise the statement
  timeout on a populated database before a long backfill migration.
- One pg connection per process, synchronous facade over the existing
  repository. Process-local coordination (rate limits, SSE fan-out, schedulers)
  is unchanged, so this is a single-replica store, not HA. The Helm chart still
  rejects `replicaCount > 1`.
- SQLite-only maintenance tooling (backup/restore drills on the SQLite file)
  does not manage Postgres; back up Postgres with the operator's own backup and
  PITR setup. Workspace files still live on the local `/data` volume.
- `DIRGHA_TEST_POSTGRES_URL=postgres://...` runs the Postgres smoke test
  (`test/postgres-smoke.test.ts`) against a disposable database; without it the
  test skips and SQLite tests are unaffected.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4100` | Listen port. |
| `HOST` | `127.0.0.1` | Bind address. Keep it loopback for a local install. |
| `DIRGHA_DB_PATH` | `data/control-plane.sqlite` | SQLite file (default store). WAL mode, foreign keys on. |
| `DIRGHA_DATABASE_URL` | *(none)* | Opt-in Postgres DSN (`postgres://` or `postgresql://`). When set, SQLite is bypassed. The server fails closed at startup if the database is unreachable; it never falls back to SQLite. One connection per process, no HA. |
| `DIRGHA_POSTGRES_CONNECT_TIMEOUT_MS` / `DIRGHA_POSTGRES_CONNECT_ATTEMPTS` | `5000` / `3` | Postgres startup connect timeout and retry count before refusing to start. |
| `DIRGHA_POSTGRES_STATEMENT_TIMEOUT_MS` | `15000` | `statement_timeout` for the Postgres session. |
| `DIRGHA_MASTER_KEY` | *(none)* | AES-256-GCM key that seals workspace Ed25519 private keys, SIEM sink secrets, TOTP secrets, OAuth tokens, automation webhook signing secrets and MCP env values at rest. Accepts 64 hex chars or base64 for 32 bytes; any other string is SHA-256 derived. **Without it, policy signing refuses with `503 master_key_unconfigured`.** |
| `DIRGHA_KMS_PROVIDER` | *(none)* | Set to `aws-kms` to unwrap the master key through a KMS/HSM instead of reading it in plaintext. Any other value is a startup refusal. |
| `DIRGHA_KMS_ENDPOINT` | *(required with KMS)* | KMS API endpoint (`https://kms.<region>.amazonaws.com` or a local proxy). |
| `DIRGHA_KMS_KEY_ID` | *(required with KMS)* | Symmetric CMK id, key id or ARN that wraps the master key. |
| `DIRGHA_KMS_REGION` | `us-east-1` | Region used for SigV4 signing. |
| `DIRGHA_MASTER_KEY_CIPHERTEXT` | *(none)* | Base64 KMS ciphertext blob of the wrapped master key; unwrapped once at startup. A KMS outage refuses startup (no plaintext fallback). |
| `DIRGHA_KMS_ALLOW_PLAINTEXT` | *(none)* | Set to `1` to allow `DIRGHA_KMS_PROVIDER=aws-kms` to run on the plaintext `DIRGHA_MASTER_KEY` when no wrapped ciphertext is set. Without it that combination is a startup refusal; the banner reports plaintext env custody, never KMS envelope. |
| `DIRGHA_KMS_ACCESS_KEY_ID` / `DIRGHA_KMS_SECRET_ACCESS_KEY` / `DIRGHA_KMS_SESSION_TOKEN` | *(none)* | Optional SigV4 credentials (set id + secret together). Omit when the endpoint needs no credentials (local proxy). |
| `DIRGHA_KMS_TIMEOUT_MS` | `5000` | Per-request KMS timeout (100–60000 ms). |
| `DIRGHA_SIEM_INTERVAL_MS` | `60000` | SIEM flush period; `0` disables the timer (manual flush still works). |
| `DIRGHA_SIEM_BATCH_SIZE` | `100` | Default events per batch when a workspace sink omits `batchSize`. |
| `DIRGHA_SIEM_MAX_ATTEMPTS` | `5` | Consecutive retryable failures before a batch is dead-lettered. |
| `DIRGHA_SIEM_TIMEOUT_MS` | `5000` | Per-delivery timeout (100–60000 ms). |
| `DIRGHA_SIEM_MAX_BATCHES_PER_RUN` | `20` | Upper bound on batches drained by one flush. |
| `DIRGHA_SIEM_ALLOWED_HOSTS` | *(none)* | Comma-separated hostnames, wildcards (`*.example.com`), IP literals or CIDRs allowed as SIEM destinations. Loopback, private, link-local and reserved destinations are refused unless named here. |
| `DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK` | `0` | Set to `1` to allow loopback/private SIEM destinations without naming each one. Link-local/metadata addresses still require an explicit allowlist entry. |
| `CORS_ORIGIN` | `http://localhost:5173` | The one origin allowed to call with credentials. |
| `DIRGHA_SESSION_TTL_HOURS` | `168` | Session lifetime. |
| `DIRGHA_APPROVAL_TTL_SECONDS` | `45` | Default S2 approval window (Ahimsa "silence = refusal"). |
| `DIRGHA_SECURE_COOKIES` | `0` | Set to `1` behind TLS. |
| `DIRGHA_CLI_ROOT` | inferred | Where `POST /api/v1/demo/run` finds a built `bin/dirgha.mjs`. Point it at your checkout. |
| `STATIC_DIR` | *(none)* | A built `dirgha-web/dist`. Served at `/` with SPA fallback; unset means the API serves no files, exactly as before. |
| `DIRGHA_PILOT_WORKSPACE_ID` | *(none)* | The one workspace the Pilot OS pipeline belongs to. Unset makes every pilot route fail closed with `503 pilot_not_configured`. |
| `DIRGHA_PILOT_INTAKE_LIMIT` | `5` | Public intake submissions per client address per ten minutes. |
| `DIRGHA_PILOT_INTAKE_EMAIL_LIMIT` | `3` | Public intake submissions per contact email per ten minutes. |
| `DIRGHA_PILOT_RETENTION_DAYS` | `365` | Days after a closed pilot's last stage change before it becomes eligible for the explicit, admin-run retention purge. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | *(none)* | GitHub OAuth app. Both halves are required before `github` appears in `/api/v1/auth/providers`. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(none)* | Google OAuth client, same both-or-neither rule. |
| `OAUTH_REDIRECT_BASE` | the request origin | Public origin used to build callback URLs, e.g. `https://console.example.com`. Set it behind a reverse proxy or TLS terminator. |
| `OAUTH_SUCCESS_PATH` | `/` when `STATIC_DIR` is set, else `/api/v1/auth/me` | Where a successful callback sends the browser. A per-attempt `?redirect=/path` overrides it; off-site values are ignored. |
| `OAUTH_STATE_TTL_SECONDS` | `600` | Lifetime of one sign-in attempt's `state`. |
| `OIDC_ISSUER_URL` | *(none)* | Enterprise SSO issuer, e.g. `https://idp.example.com/realms/dirgha`. The discovery document is fetched from `<issuer>/.well-known/openid-configuration`. |
| `OIDC_DISCOVERY_URL` | *(derived)* | Explicit discovery URL, for a provider whose metadata is not at the well-known path. |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | *(none)* | Client credentials. All three of issuer, id and secret are required before `oidc` appears in `/api/v1/auth/providers`. |
| `OIDC_REDIRECT_URI` | the request origin + `/api/auth/callback/oidc` | Exact callback registered with the IdP. Pin it when behind a proxy or TLS terminator. |
| `OIDC_SCOPES` | `openid profile email` | Requested scopes. `openid` is always added. |
| `OIDC_GROUP_CLAIM` | `groups` | Claim carrying group names, as an array or a space/comma-delimited string. |
| `OIDC_ROLE_MAP` | `{}` | JSON object of group name to `admin`, `approver` or `viewer`. `owner` is refused. |
| `OIDC_DEFAULT_ROLE` | `viewer` | Role for an account whose groups match nothing. Only `approver` or `viewer` are accepted. |
| `OIDC_WORKSPACE` | *(none)* | Workspace slug SSO grants membership into. Unset leaves membership to the workspace API. |
| `OIDC_EMAIL_VERIFIED_CLAIM` | `email_verified` | Claim that must be boolean-true before an email may link an account. See the Entra ID note. |
| `OIDC_DISCOVERY_TTL_SECONDS` | `300` | How long the discovery document and JWKS are cached before a refetch. |
| `SAML_ENTITY_ID` | *(none)* | Service-provider entity id, e.g. `https://console.example.com/api/auth/saml/metadata`. Required with the ACS URL and IdP metadata before `saml` appears in `/api/v1/auth/providers`. |
| `SAML_ACS_URL` | *(none)* | Service-provider Assertion Consumer Service URL, e.g. `https://console.example.com/api/auth/saml/acs`. Must be https (loopback http is accepted for local development). |
| `SAML_IDP_METADATA_URL` | *(none)* | IdP metadata XML URL. Fetched lazily and cached for `SAML_METADATA_TTL_SECONDS`. |
| `SAML_IDP_METADATA_XML` | *(none)* | Inline IdP metadata XML; takes precedence over the URL when both are set. |
| `SAML_IDP_CERTIFICATE` | metadata signing certificate | IdP signing certificate as PEM or base64 DER (multiple certificates accepted for rotation). Overrides the metadata certificate when set. |
| `SAML_GROUP_ATTRIBUTE` | `groups` | Attribute carrying group names (matched by `Name` or `FriendlyName`). |
| `SAML_EMAIL_ATTRIBUTE` | *(auto)* | Attribute carrying the email address; common names and an email-shaped NameID are tried when unset. |
| `SAML_NAME_ATTRIBUTE` | *(auto)* | Attribute carrying the display name; common names and the email local part are tried when unset. |
| `SAML_ROLE_MAP` | `{}` | JSON object of group name to `admin`, `approver` or `viewer`. `owner` is refused. |
| `SAML_DEFAULT_ROLE` | `viewer` | Role for an account whose groups match nothing. Only `approver` or `viewer` are accepted. |
| `SAML_REQUIRED_GROUPS` | *(none)* | Comma-separated groups a user must belong to for SSO-owned access; a user outside all of them loses SSO-owned access. |
| `SAML_WORKSPACE` | *(none)* | Workspace slug or id SSO grants membership into. Unset leaves membership to the workspace API. |
| `SAML_METADATA_TTL_SECONDS` | `300` | IdP metadata cache lifetime. |
| `RESEND_API_KEY` | *(none)* | Enables the lead confirmation email. Unset means the send is skipped and recorded as skipped on the row. |
| `RESEND_FROM` | `Dirgha <hello@dirgha.ai>` | Sender address for that confirmation. |
| `LEADS_NOTIFY_TO` | *(none)* | Optional comma-separated owner recipients for a new-lead notification. Unset, or no valid address, disables it. At most 5 valid addresses are used; malformed and duplicate entries are dropped rather than sent. Best-effort: it also needs `RESEND_API_KEY`, it cannot fail the request, it never changes the public lead response, and its outcome is logged only when `DIRGHA_CP_DEBUG=1`. |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Where `/api/v1/local/models` looks for Ollama. |
| `LLAMA_SERVER_BASE_URLS` | `http://127.0.0.1:8080,http://127.0.0.1:8081` | comma-separated llama-server roots. |
| `VLLM_BASE_URL` | `http://127.0.0.1:8000` | vLLM root. |
| `LOCAL_MODEL_PROBE_TIMEOUT_MS` | `250` | Hard per-provider deadline for that probe. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(none)* | Optional OTLP/HTTP JSON base URL (for example `http://127.0.0.1:4318`). When set to a valid `http:` or `https:` URL, each completed HTTP request exports one server span to `<endpoint>/v1/traces`; unset means tracing is a no-op. |
| `OTEL_EXPORTER_OTLP_HEADERS` | *(none)* | Optional comma-separated `k=v` headers for trace export; `authorization` is forwarded, e.g. `authorization=Bearer …`. |
| `OTEL_SDK_DISABLED` | *(none)* | Set to `true` to disable trace export even when an endpoint is configured. |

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

## Enterprise SSO (generic OIDC)

The control plane is an OpenID Connect **relying party**, not an integration with
one vendor. Every endpoint comes from the provider's discovery document, so the
same code runs against Keycloak, Microsoft Entra ID and Okta. SAML 2.0 is a
separate service-provider slice documented in
[docs/security/SAML-SSO.md](../../docs/security/SAML-SSO.md); SCIM provisioning
is documented in [docs/AGENT-INTEGRATION.md](../../docs/AGENT-INTEGRATION.md)
§3.3.

### The flow

1. `GET /api/auth/oidc` mints a single-use `state` (only its SHA-256 is stored), a
   PKCE `code_verifier` and a `nonce`, pins the state to the browser in an
   `HttpOnly` cookie scoped to `/api/auth`, and redirects with
   `response_type=code`, `code_challenge_method=S256`, `scope`, `state` and
   `nonce`. The implicit flow is never used.
2. `GET /api/auth/callback/oidc` requires the cookie state to match the query
   state, consumes the row atomically (a replay always fails), exchanges the code
   with the verifier, and verifies the ID token: signature against the provider's
   JWKS, then `iss`, `aud` (and `azp` when several audiences are present), `exp`,
   `iat`, `nbf` and `nonce`, all with a 60-second clock skew.
3. `email_verified` — or the claim named by `OIDC_EMAIL_VERIFIED_CLAIM` — must be
   boolean-true. An absent or false value is refused with
   `403 oauth_email_unverified` and no account is created.
4. The account is resolved by verified email exactly as GitHub and Google do — an
   existing identity wins, then an email match is attached, then a new account is
   created — and the session is issued through the same `issueSession` path
   password login uses.

Identities live in the existing `oauth_identities` table with `provider = "oidc"`
and `provider_user_id = "<issuer>#<sub>"`, so two identity providers that both
claim subject `1` cannot collide. There is one identity mechanism, not two.

An unknown `kid` forces exactly one JWKS refetch, rate-limited to three per
minute, so a rotated key costs one extra round trip and a hostile token cannot
drive a fetch loop.

### Group-to-role mapping

`OIDC_ROLE_MAP` maps group names to `admin`, `approver` or `viewer`; `owner` is
refused outright because it belongs to whoever created the workspace. When
several mapped groups are present the highest-ranked one wins. No match applies
`OIDC_DEFAULT_ROLE`, which is never `admin` and never `owner`.

The mapping is written to `workspace_members` at every sign-in, so a change in
the directory takes effect on the next login. SSO only rewrites memberships it
granted itself — recorded in `oidc_role_grants` — so a role an administrator set
by hand is never quietly undone. When the two disagree, SSO relinquishes the
grant rather than overruling the human.

### Back-channel logout

When the discovery document advertises `backchannel_logout_supported`, the
control plane serves `POST /api/auth/backchannel/oidc`. The logout token is
verified like an ID token, plus the OIDC Back-Channel Logout rules: it must carry
the `http://schemas.openid.net/event/backchannel-logout` event and a `jti`, and
it must carry **no** `nonce` and **no** `exp`. A valid token revokes every live
session for that subject and records the event in `oidc_logout_events`; a
replayed `jti` is accepted and recorded once.

**If your provider does not advertise `backchannel_logout_supported`, the
endpoint returns 404 and ending the session at the IdP does not end a Dirgha
session.** That is a real gap, stated rather than papered over: the console
session then ends only by logging out of Dirgha or by expiry. Keycloak advertises
the capability once the client registers a back-channel logout URL (the realm
import below does); an Entra ID single-tenant app registration advertises it; for
Okta it depends on the org's sign-on policy.

### Proving it against Keycloak

`docker-compose.sso.yml` plus `sso/keycloak-realm.json` bring up a throwaway
Keycloak whose realm already contains two demo users — `ada@example.com` in the
`dirgha-approvers` group and `grace@example.com` in none — and the
`dirgha-console` client with the callback and back-channel URLs registered.

```bash
cd packages/control-plane
docker compose -f docker-compose.sso.yml up          # Keycloak on 127.0.0.1:8080
```

In a second terminal, run the control plane against it:

```bash
export OIDC_ISSUER_URL=http://127.0.0.1:8080/realms/dirgha
export OIDC_CLIENT_ID=dirgha-console
export OIDC_CLIENT_SECRET=dirgha-demo-client-secret   # demo value, from the realm import
export OIDC_REDIRECT_URI=http://127.0.0.1:4100/api/auth/callback/oidc
export OIDC_ROLE_MAP='{"dirgha-approvers":"approver"}'
export OIDC_WORKSPACE=acme
node packages/control-plane/src/server.ts
```

Register `http://127.0.0.1:4100/api/auth/callback/oidc` as the client's redirect
URI — the realm import already does — create the `acme` workspace, then open
`http://127.0.0.1:4100/api/auth/oidc`. Ada lands as `approver` in `acme`; Grace
lands as the default `viewer`. The admin console is at
`http://127.0.0.1:8080/admin` as `admin` / `dirgha-demo-admin`.

Every credential in `docker-compose.sso.yml` and the realm import is a labelled
demo value for a throwaway local container. `KEYCLOAK_ADMIN_PASSWORD` and
`DIRGHA_OIDC_CLIENT_SECRET` are read from the environment with demo defaults; a
real deployment registers its own client and supplies its own secret.

### Microsoft Entra ID

| Field | Value |
|---|---|
| `OIDC_ISSUER_URL` | `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| `OIDC_CLIENT_ID` | Application (client) ID from the app registration |
| `OIDC_CLIENT_SECRET` | A client secret from **Certificates & secrets** |
| Redirect URI | **Web** platform: `https://<console-host>/api/auth/callback/oidc` |
| `OIDC_SCOPES` | `openid profile email` |
| `OIDC_GROUP_CLAIM` | `groups` |
| `OIDC_EMAIL_VERIFIED_CLAIM` | `xms_edov` (see below) |

App registration → **Token configuration** → *Add groups claim* → **Security
groups**, set to emit in the **ID token**. Entra emits group **object IDs**, not
display names, so the keys in `OIDC_ROLE_MAP` must be those GUIDs:

```bash
export OIDC_ROLE_MAP='{"6f0f3a2e-...":"admin","b41c9d77-...":"approver"}'
```

Entra does **not** set `email_verified` for work or school accounts — it appears
only for Microsoft accounts with a verified address. Left at the default, every
Entra work-account sign-in is refused with `403 oauth_email_unverified`, which is
the right fail-closed behaviour for an unverified claim and useless in practice.
Set `OIDC_EMAIL_VERIFIED_CLAIM=xms_edov` to use the claim Entra does provide for a
tenant that owns the email domain (domain-owner-verified). If your tenant emits
neither, add a verified email claim through a claims-mapping policy rather than
weakening the check.

### Okta

| Field | Value |
|---|---|
| `OIDC_ISSUER_URL` | `https://<your-okta-domain>` for the org authorization server, or `https://<your-okta-domain>/oauth2/<auth-server-id>` |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | From the OIDC web app integration |
| Sign-in redirect URI | `https://<console-host>/api/auth/callback/oidc` |
| Back-channel logout URL | `https://<console-host>/api/auth/backchannel/oidc` |
| `OIDC_SCOPES` | `openid profile email` |
| `OIDC_GROUP_CLAIM` | `groups` |
| `OIDC_EMAIL_VERIFIED_CLAIM` | `email_verified` (Okta sends it) |

In the app integration enable **Authorization Code** with **Require PKCE as
additional verification**, and clear the implicit and hybrid grants. Add a
`groups` claim — *Sign On* → *OpenID Connect ID Token* → *Add claim*, value type
**Groups**, filter **Matches regex** `.*`, included in the **ID Token**. Okta
sends `email_verified` for directory users, so the default verification claim
needs no change.

Okta's group claim is a list of names (`Everyone`, `dirgha-approvers`) for the org
authorization server and can be a list of group IDs for a custom one — check the
ID token you actually receive and use those exact strings as `OIDC_ROLE_MAP`
keys.

### What is not here

- No implicit flow, no password grant, no token in a URL fragment.
- No account is ever linked by an unverified email address.
- No `owner` from a claim, and no default role that escalates.
- No SAML single logout, IdP-initiated SSO, encrypted assertions or SP-signed
  AuthnRequests (see [docs/security/SAML-SSO.md](../../docs/security/SAML-SSO.md)).

## Enterprise SSO (SAML 2.0)

The control plane is also a SAML 2.0 service provider for SP-initiated Web
Browser SSO. `GET /api/auth/saml/metadata` serves SP metadata,
`GET /api/auth/saml` redirects with an HTTP-Redirect AuthnRequest, and
`POST /api/auth/saml/acs` validates a signed Response/Assertion (XML signature
against the configured IdP certificate, Conditions/NotBefore/NotOnOrAfter,
Audience, InResponseTo, single-use assertion ID) and issues the same session
cookies as password and OIDC login. Configuration is environment-only
(`SAML_ENTITY_ID`, `SAML_ACS_URL`, `SAML_IDP_METADATA_URL` or
`SAML_IDP_METADATA_XML`, `SAML_IDP_CERTIFICATE`, role and attribute mapping)
and the provider fails closed when unconfigured. Full setup, validation rules,
error codes and limits are in
[docs/security/SAML-SSO.md](../../docs/security/SAML-SSO.md).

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
| POST | `/api/v1/workspaces/:id/lockouts/unlock` | admin | Clear a workspace member's login email and approval step-up lockout buckets. |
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
| POST | `/api/v1/approvals/:id/decide` | approver | Approve or refuse inside the window; `410` after it. Quorum approvals accept `stepUp` and an S2 `ticket`. |
| GET | `/api/v1/events?workspaceId=` | any | Server-Sent Events for the console. |
| POST | `/api/v1/traces/ingest` | approver | Store a trace bundle, with a real verification result. |
| POST | `/api/v1/traces/verify` | any | Verify an uploaded bundle offline. |
| GET | `/api/v1/traces?workspaceId=` | viewer | Ledger with valid/invalid counts. |
| POST | `/v1/receipts:append` | approver | Sign a canonical `dirgha.receipt/v1` with the workspace key and append it to the per-root hash chain (idempotent on `eventId`). |
| GET | `/v1/receipts:verify?workspaceId=&root_dag_id=` | viewer | Re-verify the stored receipt chain for one root; `include=receipts` returns the chain. |
| GET | `/api/v1/traces/export?workspaceId=` | admin | Audit bundle in JSON or NDJSON, with `x-dirgha-bundle-digest`. |
| GET | `/api/v1/workspaces/:id/keys` | viewer | Active signing key plus every key version (public material only). |
| POST | `/api/v1/workspaces/:id/keys/rotate` | admin | Retire the active key and mint a new version; old receipts keep verifying. |
| POST | `/api/v1/workspaces/:id/keys/:keyId/revoke` | admin | Revoke a retired key version so its receipts fail closed. |
| GET | `/api/v1/workspaces/:id/siem` | viewer | SIEM sink config (secret redacted) and export status. |
| PUT | `/api/v1/workspaces/:id/siem` | admin | Configure the webhook or syslog sink (JSON or CEF). |
| DELETE | `/api/v1/workspaces/:id/siem` | admin | Remove the SIEM sink. |
| POST | `/api/v1/workspaces/:id/siem/flush` | admin | Flush pending events to the sink now. |
| POST | `/api/v1/workspaces/:id/siem/test` | admin | Send one synthetic `siem.test` event through the sink. |
| GET | `/api/v1/workspaces/:id/siem/dead-letters` | admin | List permanently refused batches. |
| POST | `/api/v1/workspaces/:id/siem/dead-letters/:deadLetterId/replay` | admin | Re-deliver a dead-lettered batch. |
| GET | `/api/v1/workspaces/:id/retention` | viewer | Effective retention policy, legal hold and eligible counts. |
| PUT | `/api/v1/workspaces/:id/retention` | admin | Set per-workspace TTL days (0 = keep forever). |
| POST | `/api/v1/workspaces/:id/retention/legal-hold` | admin | Place or lift a legal hold (reason required to place). |
| POST | `/api/v1/workspaces/:id/retention/preview` | admin | Dry-run: cutoffs and eligible counts, deletes nothing. |
| POST | `/api/v1/workspaces/:id/retention/purge` | admin | Run the TTL purge and write a signed deletion receipt (`vacuum: true` reclaims pages after commit). |
| GET | `/api/v1/workspaces/:id/retention/receipts` | viewer | Deletion receipts with verification status and the receipt-chain check. |
| GET | `/api/v1/workspaces/:id/retention/receipts/:receiptId` | viewer | One deletion receipt with verification status. |
| POST | `/api/v1/auth/webauthn/login/options` | — | Start a passkey sign-in (optional `email` to bind the challenge). |
| POST | `/api/v1/auth/webauthn/login/verify` | — | Verify a passkey assertion and issue the session cookie + CSRF token. |
| DELETE | `/api/v1/auth/webauthn/credentials` | session | Revoke every passkey on the account (recovery). |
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

## Audit export and retention

`GET /api/v1/traces/export?workspaceId=…` exports one workspace's trace ledger
as a `dirgha.audit-export.v1` bundle. It requires the `admin` role (or `owner`).
`format=json` is the default; `format=ndjson` returns
`application/x-ndjson` with one header line, one line per trace and one footer
line. Both formats return the `x-dirgha-bundle-digest` header: in JSON it equals
the body's `bundleDigest`, and in NDJSON the same digest appears in the header
and footer lines. When a workspace signing key is available the bundle is
Ed25519-signed; otherwise it is explicitly marked `unsigned-digest-only`.

Traces are append-only at the API layer: there is no trace delete route and no
trace TTL or deletion job. In the on-prem container the SQLite file lives on the
`dirgha-data` volume at `/data/dirgha.db` through `DIRGHA_DB_PATH`. Back it up by
taking a volume snapshot. The retention period is the deployment's backup
policy, not an in-product trace-retention setting; the pilot retention purge
does not delete trace rows. For legal hold, export and preserve the bundle and
its digest before decommissioning the workspace or its storage.

### Persisted rate limits and automatic retention

Rate-limit counters are write-through to SQLite (`rate_limit_hits`), keyed by a
namespaced bucket, so a restart does not hand out a fresh budget. The in-memory
map still answers the hot path; the first touch of a bucket hydrates its window
from the store. If the store cannot be read or written, the in-memory limit
stays armed and the failure is logged: a store outage never turns a limited
endpoint into an unlimited one. `DIRGHA_RATE_LIMIT_PERSIST=0` keeps counters
in-process only.

A retention sweep runs once at startup and then on a timer:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DIRGHA_RETENTION_INTERVAL_MS` | `21600000` (6 h) | Sweep period; `0` disables the timer (manual runs still work) |
| `DIRGHA_APPROVAL_RETENTION_GRACE_SECONDS` | `86400` | Grace after an approval's own TTL before the expired row is deleted |
| `DIRGHA_AUDIT_EXPORT_RETENTION_DAYS` | `90` | Days a rotated audit-export artifact is kept (max 3650) |
| `DIRGHA_RETENTION_BATCH_LIMIT` | `500` | Rows per `DELETE`; the sweep repeats until drained (max 5000) |
| `DIRGHA_RETENTION_EPHEMERAL_GRACE_SECONDS` | `3600` | Grace after an OAuth state, MFA challenge, pairing code, presence row or idempotency key expires |
| `DIRGHA_RETENTION_TERMINAL_RECORD_DAYS` | `90` | Days a fired/cancelled timer or delivered provider-event dedupe row is kept |
| `DIRGHA_RETENTION_ACCESS_DAYS` | `30` | Days a dead session, unaccepted expired invite or expired share token is kept |
| `DIRGHA_RETENTION_CONTACT_DAYS` | `180` | Days a terminal contact submission is kept (pending rows are never deleted) |
| `DIRGHA_RETENTION_BILLING_WEBHOOK_DAYS` | `400` | Days a billing webhook dedupe row is kept |
| `DIRGHA_RETENTION_COST_LEDGER_DAYS` | `365` | Days a per-step cost-ledger row is kept |
| `DIRGHA_RETENTION_EVENT_DAYS` | `90` | Days the workspace event replay stream is kept (events an enabled SIEM sink has not exported yet are never swept) |

What the sweep covers, and only this:

- `approvals` rows in a terminal `expired` / `expired_unowned` state whose
  `expires_at` is older than the grace window. Pending, approved and refused
  rows are never selected, and the status predicate is re-checked on the delete.
- `audit_export_artifacts` that a newer export for the same workspace rotated
  (`rotated_at IS NOT NULL`) and that are older than the retention window. A
  current (unrotated) export survives any age.
- `rate_limit_hits` whose window has closed, and `login_lockouts` whose lockout
  elapsed.
- Dead access rows: `sessions` past their own expiry, `workspace_invites` that
  expired without ever being accepted, and `run_shares` past their expiry.
- Expired single-use rows: `oauth_states`, `mfa_challenges`, `pairing_codes`,
  `shared_project_presence` and `idempotency_keys`. An unexpired row is never
  selected.
- Terminal operational rows: `automation_timers` already `fired`/`cancelled`,
  and `automation_event_deliveries` past the dedupe window. A pending timer is
  never selected.
- `contact_submissions` in a terminal `sent`/`failed`/`skipped`/`spam` state.
  A `pending` submission is never selected.
- `billing_webhook_events`, the workspace `events` replay stream and
  `avatar_cost_ledger` rows past their long windows. Events whose `seq` is past
  the checkpoint of an enabled SIEM sink are skipped, so an outage longer than
  the event window cannot delete the unexported backlog; the table can grow
  while a sink is down until it catches up.

Every batch that deletes rows writes a `retention_journal` row under the exact
cutoff used, in the same transaction as the delete, so a sweep can be
reconstructed afterwards. Deletion is batched and bounded per statement.

What it does **not** cover, deliberately: `traces`, `evidence_bundles`,
`desktop_evidence`, `scans`, `run_records`, `published_artifacts`, the
append-only audit chains (`approval_audit`, `approval_votes`,
`shared_project_audit`, `billing_reconciliation_audit`), billing orders and
pilot records, SCIM/OIDC/SAML grants, users, policies, or the retention journal
itself. Those are evidence, financial or audit records and are removed only by
tenant/workspace deletion or the explicit pilot retention purge. There is no
legal hold and no operator preview; trace retention remains the deployment's
backup policy, as described above.

Malformed retention configuration is refused at startup (`EXIT_CONFIG`), not
silently converted to a different policy. `DIRGHA_RETENTION_INTERVAL_MS=0`
disables the timer; a manual `runRetention` call still works.

### Workspace retention and purge

Each workspace can set its own TTL policy (`GET/PUT /api/v1/workspaces/:id/retention`):
`traceRetentionDays`, `evidenceRetentionDays`, `runRetentionDays`,
`scanRetentionDays`, `desktopRetentionDays` and `backupRetentionDays`
(1–3650; `0` means keep forever for the five data tables; `backupRetentionDays`
must be at least 1). Defaults are 365 / 365 / 180 / 180 / 180 / 35 days. The
defaults are display-only until a policy is stored: `GET …/retention` and an
explicit purge use them, but the scheduler only purges workspaces with a stored
policy, so nothing is deleted automatically until an admin saves one. A policy
update must name at least one known field: an unknown field or an empty body
is a `400` and stores nothing.

- **Legal hold.** `POST …/retention/legal-hold` with `{ active: true, reason }`
  blocks every purge for the workspace with `409 legal_hold_active` until an
  admin lifts it. The reason, actor and timestamp are stored on the policy.
- **Preview and dry run.** `POST …/retention/preview` (read-only, no CSRF by
  design) and `POST …/retention/purge` with `{ dryRun: true }` return cutoffs
  and eligible counts per table and delete nothing. `dryRun` must be a JSON
  boolean and `source` must be `"primary"` or `"restored_backup"`; any other
  value is a `400`, never a real purge.
- **Purge.** `POST …/retention/purge` deletes rows whose `created_at` is at or
  before the cutoff in `traces`, `evidence_bundles`, `run_records`, `scans` and
  `desktop_evidence`, in bounded batches. Deleting a run record also removes
  its `run_shares` and `run_comments` rows; those counts are journaled and
  included in the receipt's `deletedByTable` and `totalDeleted` so a cascade is
  never understated. The deletes, their `retention_journal` rows, the signed
  receipt and the `retention.purged` event commit as one transaction: a failure
  rolls every delete back. `vacuum` must be a JSON boolean; `{ vacuum: true }`
  runs SQLite `VACUUM` after the transaction commits to reclaim free pages
  (SQLite refuses `VACUUM` inside a transaction), and every purge truncates the
  WAL with `PRAGMA wal_checkpoint(TRUNCATE)` so deleted pages do not linger in
  the log. The result reports `maintenance: { vacuumed, walCheckpoint }`.
- **Deletion receipt.** Each purge writes a `dirgha.deletion-receipt.v1` row
  with the policy snapshot, cutoffs, per-table counts, a SHA-256 digest and —
  when a workspace key is available — an Ed25519 signature. Each receipt also
  records `previousReceiptDigest`, the digest of the workspace's previous
  receipt (null for the first), forming a hash chain across purges. The receipt
  records `restoreExpiryAt` (purge time + `backupRetentionDays`).
  `GET …/retention/receipts` returns each receipt with a fresh verification
  verdict (`valid`, `digestValid`, `signatureValid`, `keyStatus`) plus a
  `chain` verdict (`valid`, `checked`, `head`, and `reason`/`brokenReceiptId`
  when a receipt was removed or rewritten); `GET …/retention/receipts/:id`
  returns one receipt with its verification. A tampered row fails with
  `digest_mismatch`, and a missing or rewritten link fails the chain with
  `chain_break` or `receipt_invalid:*`. An unsigned receipt is refused with
  `signature_missing` when a workspace signing key already existed at purge
  time (stripping the signature from a signed receipt is tampering); a receipt
  that was legitimately digest-only because no key existed then stays valid
  after a key is minted. A workspace with a signing key therefore never
  commits an unsigned receipt: if the purge cannot sign (missing
  `DIRGHA_MASTER_KEY` → `503 master_key_unconfigured`, or an unreadable /
  mismatched key → `500 workspace_key_unreadable`), the transaction rolls back
  and nothing is deleted. Receipts are listed and chained in append order, so
  a backwards clock step does not break the chain.
- **Restored backups.** Running the same purge against a restored database copy
  with `{ source: "restored_backup" }` removes the resurrected rows and records
  a second receipt marked `restored_backup`. `source` is supplied by the caller
  and signed as claimed; deriving it from server-side context is a later release.
- **Automated.** The retention scheduler runs the workspace purge for every
  workspace with a stored policy on each tick (startup + `DIRGHA_RETENTION_INTERVAL_MS`),
  skipping legal holds; the receipt's `purgedBy` is `system:scheduler`.

What the workspace purge does **not** touch: append-only audit chains
(`approval_audit`, `approval_votes`, `shared_project_audit`,
`billing_reconciliation_audit`), billing orders, pilot records, users,
policies, keys, SIEM state or the receipts themselves. Those remain governed by
the global dead-row sweep above or by explicit tenant deletion.

### SIEM export

One sink per workspace (`PUT /api/v1/workspaces/:id/siem`):

- **Webhook** — `{ type: "webhook", url, format: "json" | "cef", secret?, batchSize? }`.
  Public destinations must use HTTPS; plain HTTP is allowed only for loopback
  or private destinations the operator allowed. URLs with embedded credentials
  are refused. `secret` is sealed with `DIRGHA_MASTER_KEY` and used to
  HMAC-SHA256 the exact body (`x-dirgha-signature: sha256=<hex>`); responses
  only ever say `hasSecret`. Omitting `secret` on an update keeps the stored
  secret; send `secret: null` to clear it (an empty string or non-string is a
  `400`).
- **Syslog** — `{ type: "syslog", host, port, transport: "tcp" | "udp" | "tls", format }`.
  Public destinations must use TLS; plain TCP/UDP is allowed only for loopback
  or private destinations the operator allowed. RFC 5424 messages (facility 13,
  severity mapped from the event severity, structured data `[dirgha@32473 …]`
  with SD-PARAM escaping), octet-counted framing on TCP/TLS and one datagram
  per message on UDP. Syslog has no HMAC secret; sending `secret` with a syslog
  sink is a `400`.
- **Destination policy (SSRF allowlist).** Loopback, private, link-local
  (including the cloud metadata address `169.254.169.254`), CGNAT, multicast
  and reserved destinations are refused with `400 siem_destination_not_allowed`
  unless the host is named in `DIRGHA_SIEM_ALLOWED_HOSTS` (hostname, wildcard
  `*.example.com`, IP literal or CIDR) or `DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK=1`
  is set for a local/in-VPC collector. Link-local and reserved addresses always
  require an explicit IP/CIDR allowlist entry. The policy is checked when the
  sink is saved and again before every delivery, where the hostname is resolved
  and every answer is checked — a DNS record that changes to an internal
  address after configuration is refused (`siem_destination_not_allowed`) and
  the checkpoint is held. Delivery then connects only to those validated
  addresses (a pinned socket `lookup`; UDP uses the matching `udp4`/`udp6`
  family and prefers an IPv4 answer when both families were validated), so a
  second DNS answer cannot rebind the connection; a delivery with no validated
  address list is refused rather than falling back to an OS lookup. Webhook
  redirects are never followed: a 3xx response is a permanent refusal
  (`HTTP <status>; redirects are not followed`) and the batch is dead-lettered
  for admin replay. Syslog hosts are normalized on save and on read (`[::1]`
  → `::1`).
  Public destinations with plain HTTP/TCP/UDP are refused with `400
  siem_destination_insecure`.

Every event is a `dirgha.siem.event.v1` envelope: `id`, per-workspace
`sequence`, `type`, `category`, `action`, `outcome`, `severity` (0–10),
`occurredAt`, `correlation` (`workspaceId`, `actorId`, `actorKind`, `runId`,
`approvalId`, `incidentId`, `requestId`, `traceId`), `redaction`
(`dirgha.redaction.v1` + `fieldsRedacted`) and `integrity` (`payloadDigest`,
`prevDigest`, `digest`). The digest chains each exported event to the previous
one, so a receiver can detect a dropped, reordered or edited event.

Classification covers approval requested/approved/denied/expired/cancelled/
applied, trace ingest and tamper detection (`trace.ingested` with
`valid: false` → `trace.tamper_detected`, outcome `deny`, severity 8), evidence
and scan ingest, policy signing, auth lockout unlock, passkey login/revocation,
key rotation/revocation, retention purge/policy/legal hold and SIEM
configuration. Unknown types export as `category: "other"`.

Redaction is part of the schema: secret-shaped keys (`password`, `secret`,
`token`, `authorization`, `cookie`, `csrf`, `apiKey`, `privateKey`,
`accessKeyId`, `signingKey`, `encryptionKey`, `masterKey`, `jwt`, `bearer`,
`credential`, `sessionId`, `totp`, `recoveryCode`, …) and raw restricted inputs
(`input`, `inputJson`, `prompt`, `transcript`, `content`, `messages`, `env`,
`stdout`, `stderr`, `command`, `args`, `diff`, `patch`, `code`, …; matched
case-insensitively) are replaced with `[redacted]` and named in
`fieldsRedacted`; strings over 512 characters are truncated; depth, array
length and key count are bounded. RFC 5424 SD-PARAM values strip control
characters and escape `\`, `"` and `]`.

Delivery is replay-safe: the checkpoint is the monotonic per-workspace `seq`
of the last acknowledged event plus the last envelope sequence and chain
digest. `seq` comes from a persistent per-workspace counter (`event_sequences`)
and is never reused — unlike a SQLite rowid, which restarts when the table
empties — so a retention purge can never make the exporter skip new events. A
retryable failure (network, timeout, 429, 5xx) leaves the checkpoint untouched
and the next flush re-sends the identical batch (same ids, sequences and
digests). A permanent 4xx or `DIRGHA_SIEM_MAX_ATTEMPTS` consecutive failures
moves the batch to `siem_dead_letters` and advances the checkpoint so one
poison batch cannot block the stream; `POST …/siem/dead-letters/:id/replay`
re-delivers it. The dead-letter queue is capped at 500 rows per workspace
(oldest dropped). Flushes for one workspace are serialised in-process and the
checkpoint only moves forward, so a manual flush cannot race the scheduler into
double delivery or a rewound checkpoint. Events an enabled sink has not
exported yet are protected from the event retention sweep; if events are
removed out of band the flush reports `gapsDetected` and the scheduler logs it.
`POST …/siem/test` sends one out-of-band `siem.test` event with `sequence: 0`
and `prevDigest: null` without moving the checkpoint. The scheduler flushes
every enabled sink every `DIRGHA_SIEM_INTERVAL_MS` (default 60 s; `0` disables
the timer). Delivery is at-least-once: receivers should deduplicate on
`id`/`sequence`.

### Signing-key rotation and KMS/HSM custody

`workspace_keys` remains the active-key pointer; `workspace_key_versions`
keeps every key ever minted (`active` → `retired` → `revoked`).

- `POST /api/v1/workspaces/:id/keys/rotate` retires the active version and
  mints a new Ed25519 keypair. Receipts signed before the rotation still verify
  against the retired public key (`verifyWithWorkspaceKeys` tries the active key
  first, then retired keys, and resolves a named fingerprint to its version);
  new writes use the new fingerprint.
- `POST /api/v1/workspaces/:id/keys/:keyId/revoke` revokes a retired version so
  its receipts fail closed with `signer_key_revoked`. The active key cannot be
  revoked directly (`409 active_key_not_revocable`): rotate first.
- **KMS/HSM envelope custody.** With `DIRGHA_KMS_PROVIDER=aws-kms` the master
  key is stored wrapped by a KMS CMK (`DIRGHA_MASTER_KEY_CIPHERTEXT`) and
  unwrapped through KMS `Decrypt` at startup; workspace keys and every other
  sealed secret stay sealed under it. Requests use the AWS KMS JSON 1.1
  protocol with SigV4 when credentials are configured. A KMS outage or an
  unknown ciphertext refuses startup — there is no plaintext fallback. Setting
  the provider with a plaintext `DIRGHA_MASTER_KEY` and no wrapped ciphertext is
  also a startup refusal unless `DIRGHA_KMS_ALLOW_PLAINTEXT=1` is set; the
  startup banner reports the resolved source (`KMS envelope` only when the key
  was actually unwrapped through KMS, otherwise `plaintext env; KMS configured
  but unwrapped`). `rotateMasterKey` (see `docs/security/KEY-CUSTODY.md`)
  re-wraps every sealed secret under a new master key in one transaction —
  `workspace_keys`, `workspace_key_versions`, `siem_configs.secret_ciphertext`,
  `user_mfa.secret_encrypted`, `oauth_tokens.token_ciphertext`,
  `automation_event_triggers.signing_secret_ciphertext` and
  `mcp_servers.env_sealed` — and wraps the new master key under the CMK; the
  old master key stops decrypting immediately while every existing signature
  still verifies.

### Passkey sign-in (WebAuthn)

With `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1` (plus `DIRGHA_WEBAUTHN_RP_ID` and
`DIRGHA_WEBAUTHN_ORIGINS`) the same ES256 verifier serves enrolment, passkey
sign-in and approval step-up:

1. `POST /api/v1/auth/webauthn/login/options` with an optional `{ email }`.
   With an email the challenge is bound to that account and `allowCredentials`
   names its passkeys; without one the challenge is unbound for a discoverable
   credential. An unknown email returns the same shape with an empty list, so
   the response reveals whether an email has passkeys (rate-limited to 60
   requests per minute per IP, persisted in `rate_limit_hits`).
2. `POST /api/v1/auth/webauthn/login/verify` with the assertion
   (`credentialId`, `clientDataJSON`, `authenticatorData`, `signature`). On
   success it issues the same `dirgha_session` cookie + CSRF token as password
   login, marks the user's last login, clears the email lockout bucket and
   appends `auth.passkey.login` to each workspace the user belongs to. Every
   refusal is `401 passkey_login_failed` with a named `details.reason`
   (`webauthn_origin_not_allowed`, `webauthn_signature_invalid`,
   `webauthn_challenge_unknown`, `webauthn_challenge_expired`,
   `webauthn_credential_unknown`, `webauthn_counter_regressed`,
   `webauthn_type_invalid`, `webauthn_user_presence_missing`,
   `webauthn_user_verification_missing`, `webauthn_rp_id_mismatch`).
3. Failed sign-ins count toward the same login lockout buckets as password
   login: the IP bucket always, and the email bucket when the challenge was
   bound to an account. A locked bucket returns `429 account_locked` before the
   signature is checked.
4. **Recovery and revocation.** Password (+ TOTP) login remains available; a
   user can hold up to 10 passkeys (backup keys), delete one with
   `DELETE /api/v1/auth/webauthn/credentials/:id` or all with
   `DELETE /api/v1/auth/webauthn/credentials`, then enrol a replacement. Both
   revocations append `auth.passkey.revoked` to the user's workspaces.

Limits: ES256 (P-256) only; attestation is accepted only as `fmt: "none"` and
never validated; user verification is required unless
`DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION=0`; passkey sign-in is treated as a
complete authentication when user verification is required (it does not also
ask for TOTP); there is no cross-browser CI test — the suite drives real P-256
assertions in-process.

### Failed-login lockout and approval step-up

Failed logins are counted in SQLite (`login_lockouts`) per normalized email
(NFKC + trim + lower case) and per client IP. The Nth failure inside the window
returns `429` with `Retry-After`; the row survives a restart and a success clears
the email bucket. A store read failure refuses the attempt (fail closed); a write
failure still enforces the in-memory deadline.

Approving a `high`/`critical` record requires the deciding browser session to
have re-authenticated recently (`POST /api/v1/auth/step-up` persists
`sessions.step_up_at`). Missing, revoked or expired freshness is `403
step_up_required`; deny decisions and non-high-risk records are unchanged.

The step-up endpoint accepts exactly one of two proofs:

- `{ "password": "..." }` — the account password;
- `{ "totpCode": "123456" }` (or `{ "method": "totp", "code": "..." }`) — a
  fresh code from an enrolled authenticator. The code is checked with the same
  RFC 6238 verifier and replay high-water mark as login; invalid codes count
  toward the same lockout buckets, and an account with no TOTP enrolled is
  refused with `400 totp_not_enrolled` instead of blaming the code.

With `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1` the server injects the in-tree passkey
verifier: `/api/v1/auth/webauthn/*` enrols an ES256 credential and verifies an
assertion as a `webauthn` step-up proof, while `totp` keeps the built-in RFC
6238 check. A deployment that needs a signed ticket or another scheme injects
its own `StepUpVerifier` (`createApp({ stepUpVerifier })`). When one is
configured it
must return literal `true` for every approval that requires step-up — missing
proof, a rejection, a throw or a non-boolean refuses with `403
step_up_required` (`reason: proof_required | verifier_rejected |
verifier_error`). Injection only adds a requirement: the session freshness
check above is never skipped. Without an injected verifier the historical
presence/shape check still applies to an approval's own `stepUp.required`, and
`totp` is checked by the built-in RFC 6238 verifier.

Approval decision step-up proofs also have a durable per-user lockout in the
same `login_lockouts` table under the distinct `approval-stepup:<userId>` bucket
(`src/approvals/stepup-lockout.ts`). The limit is
`DIRGHA_AUTH_LOCKOUT_EMAIL_LIMIT` (default 5), with the same window, lockout
duration and enabled switch as login; there is no approval IP bucket. Failed
proofs (`403 step_up_required` with `totp_code_invalid`, `totp_code_replayed`,
`totp_code_shape_invalid`, `proof_rejected`, `verifier_rejected` or
`verifier_error`) are counted on approve; configuration/state refusals
(`totp_method_not_allowed`, `totp_not_enrolled`, `totp_not_active`,
`totp_master_key_missing`, `totp_secret_unreadable`, `proof_required`,
`proof_method_not_allowed`) and session step-up reasons are not. The check runs
before proof verification (including an injected verifier): a locked approve is
`429` + `Retry-After` with `error.code: "account_locked"` even with a correct
code, and a store read failure is `429 lockout_unavailable` (fail closed). A
successful proof clears the bucket; deny decisions are never blocked. See
`docs/APPROVALS.md` ("Approval step-up proof lockout") for the exact contract.

**Administrative unlock.** An admin or owner of a workspace can clear a
member's failed-login email bucket and approval step-up bucket with
`POST /api/v1/workspaces/:workspaceId/lockouts/unlock` and body
`{ "email": "..." }` (session cookie + CSRF, or an admin-scoped workspace API
token). The server normalizes the email, requires the target to be a member of
that workspace, clears both `email:<normalized>` and `approval-stepup:<userId>`
from memory and SQLite, and appends a workspace event of type
`auth.lockout.unlocked` containing the actor, target and cleared bucket names.
IP buckets are never cleared: they are shared across accounts and remain the
abuse control. The unlock is idempotent; a failing durable delete returns `503
lockout_unlock_failed` and leaves the lockout in effect. Buckets are global to
the account, so an admin of any workspace containing the member clears that
member's bucket everywhere. There is no unlock UI in this package.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DIRGHA_AUTH_LOCKOUT_ENABLED` | `1` | `0` disables login and approval step-up lockouts entirely |
| `DIRGHA_AUTH_LOCKOUT_EMAIL_LIMIT` | `5` | Failures per email in the window; also the per-user limit for `approval-stepup:<userId>` |
| `DIRGHA_AUTH_LOCKOUT_IP_LIMIT` | `20` | Failures per IP in the window (login only; not used by approval step-up) |
| `DIRGHA_AUTH_LOCKOUT_WINDOW_SECONDS` | `900` | Counting window (login and approval step-up) |
| `DIRGHA_AUTH_LOCKOUT_LOCKOUT_SECONDS` | `900` | Lockout duration (login and approval step-up) |
| `DIRGHA_APPROVAL_STEP_UP_ENABLED` | `1` | Enforce step-up on high-risk approvals |
| `DIRGHA_APPROVAL_STEP_UP_TTL_SECONDS` | `300` | Freshness window |
| `DIRGHA_APPROVAL_STEP_UP_RISK_LEVELS` | `high,critical` | Risk levels that force step-up |
| `DIRGHA_APPROVAL_STEP_UP_KINDS` | empty | Extra approval kinds that force step-up |
| `DIRGHA_APPROVAL_APPROVER_RING` | empty | JSON array of `{ approverId, publicKeyPem }`; when set, quorum approve votes must carry an S2 ticket signed by the voting approver's ring key |

Coverage: password login, the password and TOTP step-up methods, and
control-plane approval decision step-up proofs on approve (including an
injected `StepUpVerifier`), under separate `email:`/`ip:` and
`approval-stepup:<userId>` buckets. Non-coverage: OAuth/OIDC/SAML/SCIM logins are
not counted here, approval proofs have no IP bucket, the local CLI approval
store is not rate-limited, the passkey verifier has no browser-authenticator
test in CI, there is no unlock UI (only the admin unlock API above), IP
lockouts are not admin-unlockable, and the lockout table is pruned only by the
retention sweep when enabled.

## Pilot OS

A paid pilot is a fixed forward chain:
`intake -> qualified -> proposed -> signed -> onboarding -> running -> review -> closed`.
`qualified`, `signed` and `running` each need a stored human approval before the
request may enter the stage; `closed` is reachable from any live stage and is
terminal. The pipeline lives in exactly one workspace
(`DIRGHA_PILOT_WORKSPACE_ID`); unset, every pilot route answers
`503 pilot_not_configured` instead of guessing a tenant.

| Method | Path | Role | Purpose |
|---|---|---|---|
| POST | `/api/v1/pilot/intake` | - | Structured intake; idempotent per `Idempotency-Key`, rate-limited per address and email. |
| GET | `/api/v1/pilot/status/:publicId` | - | Self-serve status by the opaque id the requester was handed. |
| GET | `/api/v1/pilot/requests` | viewer | Queue, newest first, filtered by `stage`/`band`; cursor pagination. |
| GET | `/api/v1/pilot/requests/:id` | viewer | One record with qualification reasons, gates, proposal, checklist and audit. |
| POST | `/api/v1/pilot/requests/:id/approvals` | approver | Record one gate decision; a second decision for the same gate is refused. |
| POST | `/api/v1/pilot/requests/:id/transition` | admin | Move one stage; the lifecycle gate decides whether it may. |
| POST | `/api/v1/pilot/requests/:id/proposals` | admin | Record a proposal/SOW reference; nothing is sent. |
| PATCH | `/api/v1/pilot/requests/:id/proposals/:proposalId` | admin | Record `sent`, `signed` or `declined` after the external act. |
| GET | `/api/v1/pilot/requests/:id/proposals/:proposalId/document` | viewer | The rendered SOW: canonical Markdown, derived HTML and the stored SHA-256. `?format=markdown\|html\|both`. |
| PUT | `/api/v1/pilot/requests/:id/onboarding` | admin | Merge the checklist; `running` waits for it to be complete. |
| POST | `/api/v1/pilot/requests/:id/delivery` | admin | Open a delivery run (`queued`); one live run per request. |
| GET | `/api/v1/pilot/requests/:id/delivery` | viewer | Every run with its approval record and evidence paths. |
| POST | `/api/v1/pilot/requests/:id/delivery/:runId/approval` | approver | Record the run's one start decision (actor, time, reason). |
| POST | `/api/v1/pilot/requests/:id/delivery/:runId/evidence` | admin | Append one evidence reference to a live run. Nothing is fetched. |
| POST | `/api/v1/pilot/requests/:id/delivery/:runId/transition` | admin | Move the run; the delivery gate decides whether it may. |
| GET | `/api/v1/pilot/audit/export` | admin | Stream `stage.changed` rows as JSONL for `?from=&to=` (UTC, at most 366 days). |
| GET | `/api/v1/pilot/retention/preview` | admin | Dry run: the configured window, its cutoff and the eligible count. Deletes nothing. |
| POST | `/api/v1/pilot/retention/purge` | admin | Delete one batch of eligible closed requests under the previewed cutoff. |

A **viewer** is read-only: it may list and open the queue but every mutation —
gate decision, stage move, proposal, onboarding, purge — refuses it with `403`.
Writes require `admin` (or the workspace `owner`). Anonymous callers get `401`,
and a member of another workspace gets `403`, never a hint that the row exists.

The **audit export** is one JSON object per line:
`{eventId, requestId, publicId, actor, from, to, reason, createdAt}`. It carries
no contact name, address, token or proposal body — only the fields the stage
audit already stored. A range wider than 366 days, or one that would return more
than 50,000 lines, is refused rather than silently truncated.

**Retention.** Closing a pilot never deletes it. Once a `closed` request has sat
unchanged for `DIRGHA_PILOT_RETENTION_DAYS` (default 365), an admin can see the
count with the preview and then purge one batch of at most 500. The purge
requires `{"confirm": true, "cutoff": "<the previewed cutoff>"}`; a cutoff newer
than the configured window is refused, so the retention period cannot be
shortened by hand, and an open request is never eligible however old it is.
Deletion removes the request together with its proposals, approvals, checklist
and audit rows, and records the run (cutoff, count, actor) in
`pilot_retention_runs` so the deletion itself is not silent. A timer never runs
this: the only path is an explicit admin call, and `remaining` tells the caller
whether another batch is needed.

### Statement of Work documents

Creating a proposal renders one deterministic document from the stored fields
and the one template (`pilot-sow/1`): parties, engagement dates, scope,
deliverables, exclusions, price band, acceptance criteria and signature
placeholders. The canonical Markdown snapshot and its SHA-256 are stored in
`pilot_proposal_documents`; HTML is derived from that snapshot on read. No model
is called and nothing is sent, signed, billed or fetched.

Every interpolated value is escaped twice: Markdown control characters are
backslash-escaped before the template, and the `marked` adapter escapes any raw
HTML token and drops link/image destinations. `renderSowHtml` additionally
refuses to return a document containing a tag outside the static template's
allowlist, so intake text cannot become a script, an event handler or a
`javascript:` URL.

A proposal is immutable once `sent` (or `signed`): the API has no content edit,
and two SQLite triggers reject an update to the terms or to the stored snapshot.
A revision creates a new version: `POST .../proposals` is accepted at `proposed`
while the current version is `sent` or `declined`, and the new version starts as
a `draft` with its own document and hash. A `signed` proposal is final; a new
engagement is a new request.

A proposal is refused with `400 proposal_incomplete` and `details.fields` naming
every missing field when scope, price band, start/end dates, acceptance criteria
or deliverables are absent. Nothing is written on refusal, so a half-document
cannot exist.

### Delivery runs

A signed pilot may have one live delivery run at a time:

```
queued -> running -> review -> closed
              \        \
               -> blocked -> (the state it paused at) | closed
```

A run records its owner, start and end time, evidence paths and outcome. It
starts `queued`; `running` needs a **signed proposal** and the run's own human
approval (actor, time and reason), and `closed` needs an outcome, a review note,
an evidence bundle reference and at least one recorded evidence path. `blocked`
requires a reason, remembers where it paused and resumes there on unblock. A
queued or blocked run may be abandoned straight to `closed`. A
refused approval is final, a closed run is terminal, and every illegal move is
refused with `409`. A correction is a new run, never an edit.

Evidence paths are opaque references the operator records. Nothing in this
process opens, uploads or fetches them; the module has no network call, no send,
no e-sign and no billing code. The one-live-run rule is a partial unique index,
not a read-then-write check, so two concurrent creates cannot both win. A
closed run does not hold the slot.

The **public** status endpoint adds `delivery: {state, startedAt, endedAt,
outcome, evidence: {count, latest: {kind, recordedAt}}}` for the newest run.
Owner, approval actor, review note, blocked reason, bundle reference and every
evidence path stay on the admin surface: a path can carry a host or a customer
name and a note is internal by definition.

No dependency was added. The candidate was XState 5 (MIT); the five states and
their domain gates are the differentiator, so a 50 KB interpreter would add
supply-chain surface without removing the code that matters. The existing
external-act test scans the whole pilot module for a network or send call site.

## ACP agent host

The control plane can host an operator-configured Agent Client Protocol agent — the same open
protocol several open agent CLIs speak — while keeping the one property they do not have:
the agent cannot act without the gate. This client implements **ACP v1**
(`protocolVersion: 1`, https://agentclientprotocol.com/protocol/v1): JSON-RPC 2.0
over stdio, newline-delimited frames, the baseline methods `initialize`,
`session/new` and `session/prompt`, the `session/cancel` notification, and the
client methods `session/update` (as a receiver) and `session/request_permission`.

### The gate

Every `session/request_permission` is judged *before* the agent is answered:

1. The agent's tool call is canonicalised with the CLI's own
   `extractToolIntent` (shell command, path, URL, S2 criticality).
2. The CLI's deterministic refusals run first (`createHeadlessPermissionEngine`):
   secret isolation, destructive shell, workspace confinement.
3. The CLI's policy engine runs next (`createPolicyEngine`): the WASM capability
   gate, then the host's rules (reads and writes inside the session sandbox are
   permitted, so an ordinary edit is not a human decision), then the shipped
   rules (deletion, shell execution, network access require approval; anything
   unrecognised is denied).

The engine is loaded from the installed CLI's `dist/safety/` — the same build
`bin/dirgha.mjs` runs. There is no second policy implementation here. A missing
build refuses the call (`lokahi.engine_unavailable`); it never falls open.

| Verdict | What the agent receives |
|---|---|
| `ALLOW` | `{"outcome":{"outcome":"selected","optionId":"allow-once"}}` |
| `REFUSE` | the reject option, with the policy reason in `_meta.dirgha` so the agent can adapt |
| `ESCALATE` | the host opens a real S2 approval, waits inside the 45-second window, then grants or denies; silence is refusal |

Every decision appends a `policy_decision` trace entry (rule id, verdict,
action, target, arguments), an escalated one adds an `approval` entry with who
decided and when, and the session seals **one** Ed25519-signed trace bundle when
it ends (abort, or idle expiry).

### Endpoints

| Method | Path | Role | Purpose |
|---|---|---|---|
| POST | `/api/v1/acp/sessions` | approver | Start a session: `{workspaceId, cwd?}` → `201 {session}`. The command, arguments and environment come only from operator configuration. |
| GET | `/api/v1/acp/sessions?workspaceId=` | viewer | Sessions this workspace has running. |
| GET | `/api/v1/acp/sessions/:id` | viewer | One session's phase, turns and trace id. |
| GET | `/api/v1/acp/sessions/:id/events` | viewer | Out-of-band SSE (approvals, agent notices). |
| POST | `/api/v1/acp/sessions/:id/prompt` | approver | One turn, streamed as SSE. |
| POST | `/api/v1/acp/sessions/:id/abort` | approver | `session/cancel`, kill the process tree, seal the trace. |

A session fails closed when its agent does: a malformed frame is a typed
`protocol_error` frame, the process is killed, and the session is marked failed
rather than left half-alive. Sessions are bounded by `DIRGHA_ACP_MAX_SESSIONS`
and die with their agent, never outliving it.

`DIRGHA_ACP_AGENT_COMMAND` and `DIRGHA_ACP_AGENT_ARGS` select the only executable
the service may start. `DIRGHA_ACP_AGENT_ENV` is an optional JSON object of explicit
child environment values; unrelated service secrets are never inherited. A
session may use only `DIRGHA_ACP_DEFAULT_CWD` unless the operator sets
`DIRGHA_ACP_ALLOW_CUSTOM_CWD=1` for a trusted single-tenant deployment. Request
fields `agentCommand` and `agentArgs` are ignored.

### Frames

`POST …/prompt` answers with `text/event-stream`, the same shape the chat route
uses. Real samples from `test/acp.test.ts`:

```
event: ready
data: {"sessionId":"acp_…","phase":"ready"}

event: tool_start
data: {"sessionId":"acp_…","id":"call_ab12cd","tool":"fs_edit","title":"Edit note.txt","status":"pending","arguments":{"path":"note.txt","content":"b
"}}

event: tool_end
data: {"sessionId":"acp_…","id":"call_ab12cd","tool":"fs_edit","verdict":"ALLOW","ruleId":"acp.allow.workspace_write","reason":"acp.allow.workspace_write: host policy: writes inside the session sandbox are permitted","approvalId":null}

event: trace
data: {"sessionId":"acp_…","type":"policy_decision","entry":{"seq":3,"kind":"policy_decision","subject":"fs_edit note.txt","verdict":"ALLOW","reason":"…","detail":{"rule":"acp.allow.workspace_write"}}}

event: token
data: {"sessionId":"acp_…","text":"edited note.txt"}

event: file_change
data: {"sessionId":"acp_…","path":"note.txt","before":"a
","after":"b
"}

event: done
data: {"sessionId":"acp_…","stopReason":"end_turn","traceId":"…","turns":1}
```

A refused call answers the agent with the reason attached, and the same reason
appears in the trace:

```json
{"outcome":{"outcome":"selected","optionId":"reject-once"},
 "_meta":{"dirgha":{"verdict":"REFUSE","ruleId":"lokahi.destructive_shell",
                    "reason":"headless-lokahi: destructive shell command refused before execution"}}}
```

An escalated one first appears as `event: trace` with
`{"type":"approval.requested","approvalId":"apr_…"}` (the console's existing
approval drawer picks it up), and `tool_end` arrives only once the decision
exists.

## From the CLI

```bash
node bin/dirgha.mjs login --url http://127.0.0.1:4100 --token drg_live_…
node bin/dirgha.mjs demo          # zero-key, works offline, exits 0
```

`dirgha demo` needs no account and no network: it signs an ephemeral Lokahi
manifest, runs real allow/refuse/escalate decisions through the policy engine
and the WASM gate, writes a hash-chained trace, verifies it, and proves a
tampered copy fails.

## Durable automation runs

Queued automation runs can be claimed under a fenced lease, heartbeated,
checkpointed, completed or retried, with expired leases reclaimed and retried
up to `max_attempts` and every transition recorded in an append-only journal.
See [docs/architecture/DURABLE-RUNS.md](../../docs/architecture/DURABLE-RUNS.md)
for the state machine, lease fencing, checkpoint limits, backoff defaults and
the claim/heartbeat/checkpoint/complete/events API contract.

## Design notes

- **Passwords**: `scrypt` (N=16384, r=8, p=1, 64-byte key) with a per-user salt,
  stored as `scrypt$N$r$p$salt$hash`, compared with `timingSafeEqual`.
- **Tokens and sessions**: only SHA-256 hashes are stored. The plaintext token
  exists exactly once, in the mint response.
- **CSRF**: double-submit. The readable `dirgha_csrf` cookie and the
  `x-dirgha-csrf` header must match each other *and* the hash stored on the
  session row. Bearer-token callers are exempt (no ambient credential).
- **Signing keys**: one active Ed25519 keypair per workspace, private key
  encrypted with AES-256-GCM under `DIRGHA_MASTER_KEY` (which a KMS/HSM can
  hold wrapped). Every key ever minted is kept in `workspace_key_versions` so
  rotation preserves old-receipt verification and revocation fails closed.
  Signatures use the same wire format as `dirgha policy sign`:
  `ed25519:<base64>` over RFC 8785 canonical JSON, plus
  `signer_key_fingerprint`.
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

## Billing webhooks and terms

Every paid workspace carries a term in `workspace_plans.expires_at`; nothing is
"paid forever". A one-time purchase gets one term from the moment it is paid
(14 days for the pilot, 30 for a one-time team payment). A subscription gets the
provider's `current_period_end` plus three days of grace, so a renewal webhook
that arrives late cannot cost a paying workspace its access. An activation event
that carries no period end (a checkout session never does) falls back to one
31-day interval, and the next event that does carry one replaces it.

A lapsed term is downgraded to `community` on the next plan read, so the
entitlement check and the stored row can never disagree. Cancellation
(`customer.subscription.deleted`, or a terminal `customer.subscription.updated`)
downgrades immediately.

A signed event cannot undo that: a late `invoice.paid` or
`checkout.session.completed` for a subscription the row already recorded as
cancelled or expired is refused, and only a *new* subscription id is treated as
a repurchase. Renewals are resolved through the metadata written at checkout
(`subscription_data[metadata][orderId]`), because an invoice inherits the
subscription's metadata rather than the session's.

**The webhook endpoint must be subscribed to these events.** Stripe does not
send them by default, and a missing `customer.subscription.*` event is invisible
to this service:

| Provider | Required events |
| --- | --- |
| Stripe | `checkout.session.completed`, `invoice.paid`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` |
| Razorpay | `payment.captured`, `order.paid` |

`invoice.paid` extends a term, `customer.subscription.created` / `.updated`
refresh the period end, and `customer.subscription.deleted` cancels. Without the
last one a cancelled customer would keep access until the stored term lapsed -
and without the first two, a live subscription would lapse one term after
`expires_at` was last refreshed. Razorpay subscriptions are not sold, so no
`subscription.*` events are required there.

On upgrade from a database written before terms existed, the migration backfills
one plan-appropriate term of grace for every paid row instead of grandfathering
it permanently; `expires_at` shows the date in `/api/v1/billing/status`.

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

## MCP servers, gated

A workspace can register MCP servers the deployment operator has approved. Registration is an administrative act,
because it decides which commands this deployment may spawn; using a tool is an approver act, because the gate
decides whether the call runs.

`DIRGHA_MCP_ALLOWED_SERVERS` is a JSON array of exact approved definitions. An
empty or missing list disables registration. Names, executable paths, argument
arrays and permitted environment keys must match exactly; a workspace cannot
turn an approved server into a different command by changing its arguments.

```bash
export DIRGHA_MCP_ALLOWED_SERVERS='[{"name":"notes","command":"node","args":["/opt/mcp/notes.mjs"],"envKeys":["NOTES_TOKEN"]}]'
```

| Method | Path | Role |
|---|---|---|
| POST | `/api/v1/mcp/servers` | admin |
| GET | `/api/v1/mcp/servers?workspaceId=` | viewer |
| DELETE | `/api/v1/mcp/servers/:id?workspaceId=` | admin |
| POST | `/api/v1/mcp/servers/:id/probe` | approver |
| POST | `/api/v1/mcp/servers/:id/tools/:tool/call` | approver |

Environment values are sealed with `DIRGHA_MASTER_KEY` (AES-256-GCM) before insert and are never returned: list
responses carry `envKeys` only, and registering a server with `env` requires the master key rather than storing a
secret in the clear.

`probe` connects over stdio, lists the server's tools and reports each tool's `riskClass` and the verdict it would
get **with empty arguments** — labelled `defaultVerdict` so nobody reads it as a result.

`…/tools/:tool/call` never reaches the server when the gate refuses. `ALLOW` returns the tool result, `ESCALATE`
opens a real 45-second approval and returns its id instead of a result, and `REFUSE` returns the rule id and reason.
Every decision is written as a signed trace entry, so what the gate stopped is offline-verifiable afterwards.

### Approval quorum (m-of-n)

Approvals accept an optional `quorum: { m, n }` (or `"2-of-3"`) at intake.
Each approve is a signed, append-only row in `approval_votes` keyed by
`(approval_id, approver_id)`; the record stays `pending` (202 with
`quorum.met`) until `m` distinct approvers approve. Deny wins. Duplicate
votes and malformed quorum are refused; insert+count run in one SQLite
transaction and progress is read from disk, so restarts keep votes. Records
without a quorum keep the single-approver behaviour, and step-up still applies
to every high-risk approve vote.

With `DIRGHA_APPROVAL_APPROVER_RING` set (the local store's registration shape,
`[{ approverId, publicKeyPem }]`), every approve vote must also carry the
voting approver's S2 ticket in the decide body's `ticket` field: the canonical
`lokahi.s2.v1` Ed25519 ticket, verified over its RFC 8785 bytes against only
that approver's ring key. Ring `approverId` values are control-plane user ids,
and the ticket's approver must be the identity casting the vote. A missing,
unsigned, malformed, expired, mismatched,
unregistered, wrong-key or replayed ticket is refused with `403
vote_ticket_rejected` and a stable `details.reason` (`ticket_missing`,
`ticket_malformed`, `ticket_signature_missing`, `ticket_signature_invalid`,
`ticket_action_mismatch`, `ticket_approval_mismatch`,
`ticket_approver_not_registered`, `ticket_key_not_in_ring`, `ticket_replayed`,
...). The verified fingerprint, nonce and ticket version are persisted on the
vote; the nonce is a durable one-use ledger, so the same ticket cannot count in
a second approval. Deny stays terminal without a ticket (deny wins). Without a
ring the historic server-signed vote path is unchanged: the server signs the
vote with the workspace key and no approver ticket is verified. An approver
mints a ticket with `dirgha policy approve --tool=<tool> --input='<json>'
--key=<approver.private.pem> --approver=<approver-id>`. Non-coverage:
no in-tree ticket minting UI, HA, encryption-at-rest, outbound SCIM, RFC 3161
TSA timestamps, ticketing connectors or signed desktop installers remain out of
scope.
