# Control Plane environment contract

Every value the Dirgha Control Plane reads is an environment variable. Nothing
is read from a file at runtime and no credential has a default.

The image built from `deploy/Dockerfile` sets `DIRGHA_REQUIRE_DEPLOY_ENV=1`.
In that mode two variables have no safe default and the process refuses to
start without them:

| Variable | Why it cannot be defaulted |
|---|---|
| `DIRGHA_DB_PATH` | Must be an absolute path on the mounted `/data` volume. A relative default writes SQLite into the image layer and loses it on the next task replacement. |
| `DIRGHA_MASTER_KEY` | Encrypts workspace Ed25519 signing keys. Without it the first policy-signing request returns `503 master_key_unconfigured`. |

A refusal is a named startup error, not a crash on the first request:

```
$ docker run --rm -e DIRGHA_DB_PATH=/data/dirgha.db <image>
dirgha-control-plane: configuration error: DIRGHA_MASTER_KEY: required: without it workspace signing keys cannot be encrypted and policy signing returns 503 master_key_unconfigured
$ echo $?
78
```

Exit code `78` is `EX_CONFIG` from `sysexits.h`. A local `npm run dev` does not
set the flag, keeps the development defaults below, and is unchanged.

## Core

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `NODE_ENV` | no | `production` (image) | no | Set by the image. Leave it in a deployment; it changes Node's own diagnostics, not the app's feature set. |
| `HOST` | no | `127.0.0.1` (image: `0.0.0.0`) | no | Bind address. Keep loopback for a local install; the image must bind all interfaces for a load balancer. |
| `PORT` | no | `4100` | no | Listen port. The templates and the healthcheck assume `4100`. |
| `DIRGHA_DB_PATH` | **yes (image) unless `DIRGHA_DATABASE_URL` is set** | `data/control-plane.sqlite` (image: `/data/dirgha.db`) | no | SQLite file (the default store). Must be absolute in the image. The directory must be writable by uid `65532`; SQLite also creates `-wal` and `-shm` beside it. |
| `DIRGHA_DATABASE_URL` | no | none | **yes** | Opt-in Postgres DSN (`postgres://` or `postgresql://`). When set, SQLite is bypassed and the control plane stores everything in Postgres. An unreachable database is a startup refusal (exit `78`), never a silent fallback to SQLite. One connection per process; this is not HA. |
| `DIRGHA_POSTGRES_CONNECT_TIMEOUT_MS` | no | `5000` | no | Per-attempt Postgres connect timeout. |
| `DIRGHA_POSTGRES_CONNECT_ATTEMPTS` | no | `3` | no | Connect attempts before startup fails closed. |
| `DIRGHA_POSTGRES_STATEMENT_TIMEOUT_MS` | no | `15000` | no | `statement_timeout` applied to the Postgres session. |
| `DIRGHA_MASTER_KEY` | **yes (image)** | none | **yes** | 32 bytes for AES-256-GCM, as 64 hex characters, base64 of 32 bytes, or any passphrase (hashed). Use `openssl rand -hex 32`. Rotating it makes previously encrypted signing keys unreadable. |
| `DIRGHA_REQUIRE_DEPLOY_ENV` | no | unset (image: `1`) | no | Turns the two checks above into startup refusals. Set by the image; do not override it in a deployment. |
| `CORS_ORIGIN` | no | `http://localhost:5173` | no | The one origin allowed to call with credentials. Set it to the console origin when the console is served from another host. |
| `DIRGHA_SESSION_TTL_HOURS` | no | `168` | no | Session lifetime. |
| `DIRGHA_APPROVAL_TTL_SECONDS` | no | `45` | no | Default S2 approval window. Silence is refusal. |
| `DIRGHA_SECURE_COOKIES` | no | `0` | no | Set to `1` behind TLS, which every cloud ingress above provides. |
| `DIRGHA_SELF_HOSTED_SEAT_LIMIT` | no | none | no | Unbilled seat override for a self-hosted deployment. Unset keeps SaaS limits. |
| `STATIC_DIR` | no | none | no | A built console bundle (`dirgha-web/dist`). Unset serves the API only. |
| `DIRGHA_CLI_ROOT` | no | inferred | no | Where the demo and chat routes find a built `bin/dirgha.mjs`. Point it at the mounted checkout, not the image. |
| `DIRGHA_CP_DEBUG` | no | `0` | no | `1` writes one request line per call to stderr. Do not enable in production. |

## Sign-in

OAuth is offered only when both halves of a provider's credential pair exist.
OIDC SSO is offered only when an issuer (or explicit discovery URL), a client id
and a client secret all exist. SAML 2.0 SSO is offered only when the SP entity
id, the ACS URL and either an IdP metadata URL or inline metadata XML exist; see
`docs/security/SAML-SSO.md` for the full setup and validation rules.

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `GITHUB_CLIENT_ID` | no | none | no | GitHub OAuth app id. |
| `GITHUB_CLIENT_SECRET` | no | none | **yes** | GitHub OAuth app secret. |
| `GOOGLE_CLIENT_ID` | no | none | no | Google OAuth client id. |
| `GOOGLE_CLIENT_SECRET` | no | none | **yes** | Google OAuth client secret. |
| `OAUTH_REDIRECT_BASE` | no | request origin | no | Public origin used to build callback URLs, e.g. `https://console.example.com`. Required behind a proxy for callbacks to match. |
| `OAUTH_SUCCESS_PATH` | no | `/` when `STATIC_DIR` is set, else `/api/v1/auth/me` | no | Where a successful callback sends the browser. |
| `OAUTH_STATE_TTL_SECONDS` | no | `600` | no | Lifetime of one sign-in attempt's `state`. |
| `GITHUB_OAUTH_AUTHORIZE_URL` | no | `https://github.com/login/oauth/authorize` | no | Override for GitHub Enterprise or a test double. |
| `GITHUB_OAUTH_TOKEN_URL` | no | `https://github.com/login/oauth/access_token` | no | Same. |
| `GITHUB_API_BASE` | no | `https://api.github.com` | no | Same. |
| `GOOGLE_OAUTH_AUTHORIZE_URL` | no | `https://accounts.google.com/o/oauth2/v2/auth` | no | Override for a test double. |
| `GOOGLE_OAUTH_TOKEN_URL` | no | `https://oauth2.googleapis.com/token` | no | Same. |
| `GOOGLE_API_BASE` | no | `https://openidconnect.googleapis.com` | no | Same. |
| `OIDC_ISSUER_URL` | no | none | no | Enterprise SSO issuer; discovery is fetched from `<issuer>/.well-known/openid-configuration`. |
| `OIDC_DISCOVERY_URL` | no | derived | no | Explicit discovery URL when the provider does not use the well-known path. |
| `OIDC_CLIENT_ID` | no | none | no | OIDC client id. |
| `OIDC_CLIENT_SECRET` | no | none | **yes** | OIDC client secret. |
| `OIDC_REDIRECT_URI` | no | request origin + `/api/auth/callback/oidc` | no | Exact callback registered with the IdP. |
| `OIDC_SCOPES` | no | `openid profile email` | no | Requested scopes; `openid` is always added. |
| `OIDC_GROUP_CLAIM` | no | `groups` | no | Claim carrying group names, as an array or a space/comma-delimited string. |
| `OIDC_ROLE_MAP` | no | `{}` | no | JSON object of group name to `admin`, `approver` or `viewer`. `owner` is refused. |
| `OIDC_DEFAULT_ROLE` | no | `viewer` | no | Role for an account whose groups match nothing. Only `approver` or `viewer`. |
| `OIDC_REQUIRED_GROUPS` | no | none | no | Comma-separated groups outside which SSO-owned access is removed. |
| `OIDC_WORKSPACE` | no | none | no | Workspace slug SSO grants membership into. |
| `OIDC_EMAIL_VERIFIED_CLAIM` | no | `email_verified` | no | Claim that must be boolean-true before an email may link an account. Entra ID uses `xms_edov`. |
| `OIDC_DISCOVERY_TTL_SECONDS` | no | `300` | no | Discovery and JWKS cache lifetime. |
| `SAML_ENTITY_ID` | no | none | no | Service-provider entity id. Required with `SAML_ACS_URL` and IdP metadata before SAML is offered. |
| `SAML_ACS_URL` | no | none | no | Service-provider Assertion Consumer Service URL; https (loopback http for local development). |
| `SAML_IDP_METADATA_URL` | no | none | no | IdP metadata XML URL; fetched lazily and cached. |
| `SAML_IDP_METADATA_XML` | no | none | no | Inline IdP metadata XML; takes precedence over the URL. |
| `SAML_IDP_CERTIFICATE` | no | metadata signing certificate | no | IdP signing certificate as PEM or base64 DER; overrides the metadata certificate. |
| `SAML_GROUP_ATTRIBUTE` | no | `groups` | no | Attribute carrying group names. |
| `SAML_EMAIL_ATTRIBUTE` | no | auto | no | Attribute carrying the email address. |
| `SAML_NAME_ATTRIBUTE` | no | auto | no | Attribute carrying the display name. |
| `SAML_ROLE_MAP` | no | `{}` | no | JSON object of group name to `admin`, `approver` or `viewer`. `owner` is refused. |
| `SAML_DEFAULT_ROLE` | no | `viewer` | no | Role when no mapped group matches; only `approver` or `viewer`. |
| `SAML_REQUIRED_GROUPS` | no | none | no | Comma-separated groups a user must belong to for SSO-owned access; a user outside all of them loses SSO-owned access. |
| `SAML_WORKSPACE` | no | none | no | Workspace slug or id SSO grants membership into. |
| `SAML_METADATA_TTL_SECONDS` | no | `300` | no | IdP metadata cache lifetime. |

## Email and contact

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `RESEND_API_KEY` | no | none | **yes** | Enables the lead confirmation email. Unset records the send as skipped. |
| `RESEND_API_BASE` | no | `https://api.resend.com` | no | Resend root. |
| `RESEND_FROM` | no | `Dirgha <hello@dirgha.ai>` | no | Sender address. The domain must be verified with the provider. |
| `LEADS_NOTIFY_TO` | no | none | no | Comma-separated owner recipients for new-lead notifications. At most five valid addresses; best effort. |
| `DIRGHA_WEB_BASE_URL` | no | `https://dirgha.ai` | no | Public web origin used to build the lead confirmation, manage and unsubscribe links in emails. Trailing slashes are stripped. |
| `CONTACT_WEBHOOK_URL` | no | none | **treat as secret** | Webhook that receives contact submissions. Unset still stores the submission. |
| `CONTACT_WEBHOOK_SECRET` | no | none | **yes** | HMAC-SHA256 key that signs the exact webhook body. |
| `CONTACT_WEBHOOK_TIMEOUT_MS` | no | `8000` | no | Webhook deadline. |

## Approval step-up and passkeys

Passkey (WebAuthn) step-up is off unless explicitly enabled, so an existing
deployment's decision path is unchanged. Enrolment binds an ES256 credential to
the signed-in user; an assertion then counts as a step-up proof for approval
decisions, exactly like a TOTP code. Only the public key and signature counter
are stored. See `docs/security/OVERVIEW.md` §2.1 for what each assertion is
checked against.

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `DIRGHA_WEBAUTHN_STEP_UP_ENABLED` | no | `0` | no | `1` turns on `/api/v1/auth/webauthn/*` and verifies `webauthn` step-up proofs. Unset, those routes answer `503 webauthn_disabled` and the decision path is the pre-existing one. |
| `DIRGHA_WEBAUTHN_RP_ID` | **when enabled** | none | no | Relying party id: the registrable domain a credential is bound to, e.g. `console.example.com`. Enabled without it, every passkey route answers `503 webauthn_not_configured`. |
| `DIRGHA_WEBAUTHN_RP_NAME` | no | `Dirgha` | no | Name the authenticator shows at enrolment. |
| `DIRGHA_WEBAUTHN_ORIGINS` | **when enabled** | none | no | Comma-separated exact origins accepted in `clientDataJSON.origin`, e.g. `https://console.example.com`. Only `http(s)://host[:port]` entries are kept; an entry with a path, query or fragment is dropped, and an empty list makes the routes answer `503`. |
| `DIRGHA_WEBAUTHN_CHALLENGE_TTL_SECONDS` | no | `120` | no | Lifetime of one enrolment or assertion challenge. A challenge is single-use and is spent before the signature is checked. |
| `DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION` | no | `1` | no | Require the authenticator's user-verification flag (biometric, PIN or system prompt) on every step-up assertion, not just user presence. `0` relaxes it to presence only; the challenge, origin, RP id, ownership, signature and counter checks are unaffected. |

## Models and chat

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `OLLAMA_BASE_URL` | no | `http://127.0.0.1:11434` | no | Ollama root for local model discovery and chat. |
| `LLAMA_SERVER_BASE_URLS` | no | `http://127.0.0.1:8080,http://127.0.0.1:8081` | no | Comma-separated `llama-server` roots. |
| `VLLM_BASE_URL` | no | `http://127.0.0.1:8000` | no | vLLM root. |
| `LOCAL_MODEL_PROBE_TIMEOUT_MS` | no | `250` | no | Hard per-provider deadline for the local-model probe. |
| `OPENROUTER_API_KEY` | no | none | **yes** | Server-side key for hosted chat. Unset means the browser must supply one. |
| `OPENAI_API_KEY` | no | none | **yes** | Fallback hosted provider. |
| `ANTHROPIC_API_KEY` | no | none | **yes** | Fallback hosted provider. |
| `OPENROUTER_DEFAULT_MODEL` | no | built-in free default | no | Preferred model id. |
| `OPENROUTER_FALLBACK_MODEL` | no | built-in free default | no | Model used when the preferred one fails. |
| `OPENCODE_BASE_URL` | no | none | no | An OpenCode server the chat bridge may call. |
| `OPENCODE_SERVER_USERNAME` | no | none | no | Basic-auth user for that server. |
| `OPENCODE_SERVER_PASSWORD` | no | none | **yes** | Basic-auth password for that server. |

## Billing

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `STRIPE_SECRET_KEY` | no | none | **yes** | Enables Stripe checkout. |
| `STRIPE_WEBHOOK_SECRET` | no | none | **yes** | Verifies the exact Stripe webhook body. |
| `RAZORPAY_KEY_ID` | no | none | no | Razorpay key id (public, but deployment-specific). |
| `RAZORPAY_KEY_SECRET` | no | none | **yes** | Razorpay key secret. |
| `RAZORPAY_WEBHOOK_SECRET` | no | none | **yes** | Verifies the exact Razorpay webhook body. |
| `RAZORPAY_PLAN_TEAM_MONTHLY` | no | none | no | Provider-side plan id that backs the paid tier. Amount and interval stay at the provider. |
| `BILLING_PUBLIC_URL` | no | `https://dirgha.ai` | no | Origin used for checkout return URLs. |

## Agent, MCP and pilot

| Variable | Required | Default | Secret | Meaning |
|---|---|---|---|---|
| `DIRGHA_MCP_ALLOWED_SERVERS` | no | `[]` | no | JSON array of allowed MCP servers: `name`, `command`, `args`, `envKeys`. It names environment variables; it does not carry their values. |
| `DIRGHA_ACP_AGENT_COMMAND` | no | none | no | Host command for an ACP agent session. Unset disables the agent host. |
| `DIRGHA_ACP_AGENT_ARGS` | no | empty | no | Space-separated arguments for that command. |
| `DIRGHA_ACP_AGENT_ENV` | no | `{}` | **may be** | JSON object of extra environment for the agent process. Secrets belong in the orchestrator's secret store, not this value. |
| `DIRGHA_ACP_DEFAULT_CWD` | no | none | no | Default working directory for an agent session. |
| `DIRGHA_ACP_ALLOW_CUSTOM_CWD` | no | `0` | no | `1` lets a request choose a working directory. |
| `DIRGHA_ACP_SESSION_TTL_MS` | no | `1800000` | no | Agent session lifetime. |
| `DIRGHA_ACP_MAX_SESSIONS` | no | `8` | no | Concurrent agent sessions. |
| `DIRGHA_ACP_REQUEST_TIMEOUT_MS` | no | `30000` | no | Per-request deadline. |
| `DIRGHA_PILOT_WORKSPACE_ID` | no | none | no | The one workspace the Pilot OS pipeline belongs to. Unset makes pilot routes fail closed with `503 pilot_not_configured`. |
| `DIRGHA_PILOT_INTAKE_LIMIT` | no | `5` | no | Public intake submissions per client address per ten minutes. |
| `DIRGHA_PILOT_INTAKE_EMAIL_LIMIT` | no | `3` | no | Intake submissions per contact email per ten minutes. |
| `DIRGHA_PILOT_RETENTION_DAYS` | no | `365` | no | Days after a closed pilot's last stage change before the explicit, admin-run purge may remove it. |
| `DIRGHA_PILOT_EVENT_SINK` | no | `stderr` | no | One JSON line per lifecycle transition: `stderr`, `off`, or a file path on `/data`. |

## Minimum viable deployment

```bash
docker run -d --name dirgha-control-plane \
  -p 4100:4100 \
  -v dirgha-data:/data \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -e DIRGHA_DB_PATH=/data/dirgha.db \
  -e DIRGHA_MASTER_KEY="$(openssl rand -hex 32)" \
  -e CORS_ORIGIN=https://console.example.com \
  -e DIRGHA_SECURE_COOKIES=1 \
  ghcr.io/dirgha/control-plane:2.2.10@sha256:<digest>
```

`scripts/cloud-smoke.sh` runs the same shape, waits for the image healthcheck,
registers one account, reads it back through the session, and checks the startup
refusal. It needs no cloud credentials.
