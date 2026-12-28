# Dirgha Integrations (`packages/integrations`)

**Open, governed integrations for agents.** One self-hosted gateway gives an
agent Gmail, GitHub, Slack, Notion, Stripe and more — without the agent ever
seeing a credential, and without sending your users' tokens to a third-party
cloud.

In the Dirgha repository, prefer the integrated verb — it injects Dirgha's
SSRF-safe fetch and defaults the data file to `~/.dirgha/integrations/`:

```bash
dirgha integrations providers
dirgha integrations search "send email"
dirgha integrations connect github ci-bot   # secret via DIRGHA_INTEGRATION_SECRET
dirgha integrations mcp                     # MCP stdio server
dirgha integrations serve                   # HTTP gateway
```

The standalone commands below (`npm start`, `node src/cli.mjs`, …) remain
supported for running this package on its own; they use the platform
`fetch` instead of Dirgha's `safeFetch`.

Dirgha builds open runtime, security, and payment infrastructure for enterprise agents and robots.

## Why this exists

Freebuff-style "1,000+ integrations in one click" usually means rented
catalogs: your customers' OAuth tokens sit in someone else's cloud, behind a
closed runtime. This gateway takes the same breadth — starter catalog below,
extensible to any REST/GraphQL API — and puts custody where it belongs:

- **Credentials encrypted at rest** (AES-256-GCM, key held by the operator),
  injected server-side at call time, never returned to the model or the API.
- **Fail-closed policy.** Reads run; writes need a recorded approval; spend
  needs approval plus an amount inside a per-connection mandate cap.
- **Verifiable receipts.** Every allow and deny joins a hash-chained audit
  log you can verify end to end.
- **Zero dependencies.** Node standard library only — no npm supply chain,
  nothing to phone home. `npm install` is a no-op.

Status: **v0.2** — 20 providers, 96 tools (including GitLab, Linear, Jira,
Datadog, Sentry and Grafana connectors, and InstaBox compute sandboxes),
HTTP + MCP + CLI surfaces, signed webhook event contract, full test suite.
See [`docs/DESIGN.md`](docs/DESIGN.md) for the
architecture and honest v0 limits, and [`docs/DISCOVERY.md`](docs/DISCOVERY.md)
for how the catalog was found and what Tier 1 adds next.

## Quickstart

Requires Node.js 20+. Generate a vault key and a gateway token:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# -> use as DIRGHA_INTEGRATIONS_KEY (64 hex chars)
openssl rand -hex 32   # -> DIRGHA_INTEGRATIONS_TOKEN
```

```bash
export DIRGHA_INTEGRATIONS_KEY=<64 hex chars>
export DIRGHA_INTEGRATIONS_TOKEN=<gateway token>
npm test               # vault, policy, mandates, settlements, security regressions, connectors, events, execution, HTTP, MCP, CLI
npm start              # HTTP gateway on :8787 (PORT to override)
```

Connect an account with a token you already hold (PAT, integration token,
OAuth access token), then search and execute:

```bash
export DIRGHA_INTEGRATION_SECRET=<github token>
node src/cli.mjs connect github "ci-bot"
node src/cli.mjs search "create issue"
node src/cli.mjs execute github issues.list <connectionId> '{"pathParams":{"owner":"acme","repo":"widgets"}}'
node src/cli.mjs execute github issues.create <connectionId> \
  '{"pathParams":{"owner":"acme","repo":"widgets"},"body":{"title":"Bug"}}' --approved
```

For OAuth providers (GitHub, Slack, Google, GitLab, Linear, Jira), build the
authorize URL, run the user through it, then exchange the code:

```bash
curl -H "Authorization: Bearer $DIRGHA_INTEGRATIONS_TOKEN" \
  "$HOST/oauth/authorize-url?provider=github&client_id=...&redirect_uri=..."
curl -X POST -H "Authorization: Bearer $DIRGHA_INTEGRATIONS_TOKEN" \
  -d '{"providerId":"github","code":"...","clientId":"...","clientSecret":"..."}' \
  $HOST/oauth/exchange
```

Refresh tokens are stored encrypted alongside the access token and refreshed
server-side when they expire. The model never sees either.

## MCP (agent hosts)

The gateway speaks MCP over stdio with five meta-tools —
`integrations.list_providers`, `integrations.search_tools`,
`integrations.get_tool_schemas`, `integrations.list_connections`,
`integrations.execute_tool` — so agents discover tools on demand instead of
carrying hundreds of schemas.

```bash
DIRGHA_INTEGRATIONS_KEY=... DIRGHA_INTEGRATIONS_APPROVAL_TOKEN=... node src/mcp.mjs
# Agent CLI: claude mcp add --scope user dirgha-integrations \
#   --env DIRGHA_INTEGRATIONS_KEY=... --env DIRGHA_INTEGRATIONS_APPROVAL_TOKEN=... -- node /path/to/src/mcp.mjs
```

Set the approval token for any deployment where a human, not the model,
must approve writes: the host reveals it out-of-band per approved action,
and the model cannot read the server's environment to mint one.

## Mandate budgets & four-eyes approval

A connection's `mandate` can carry cumulative caps (all optional; absent
fields behave exactly as before):

```json
{ "maxSingleAmount": 100, "maxDailyAmount": 500, "maxMonthlyAmount": 2000,
  "currency": "USD", "fourEyesThreshold": 250, "approvalTtlSeconds": 900 }
```

- **Rolling windows (T-317).** `maxDailyAmount` / `maxMonthlyAmount` cap
  trailing-24h / trailing-30d spend per connection. Usage is re-derived
  from the hash-chained audit log on every decision — no trusted counters
  — so it survives restart. Breaches deny with `SPEND_LIMIT_WINDOW_DAILY`
  / `SPEND_LIMIT_WINDOW_MONTHLY`, the reason naming used, amount, cap and
  the reset time (when the oldest contributing spend ages out).
- **Four-eyes (T-318).** With `DIRGHA_INTEGRATIONS_APPROVAL_KEY` set on the
  server, spend at/above `fourEyesThreshold` needs a signed approval record
  `{approverId, agentId, providerId, toolId, connectionId, amount,
  timestamp, signature}` (HMAC-SHA256, minted out-of-band by the approver's
  tooling via `signApproval` in `src/approvals.mjs`). Self-approval,
  expired (default TTL 900s, overridable per mandate) and tampered records
  deny with `SELF_APPROVAL` / `APPROVAL_EXPIRED` / `APPROVAL_INVALID`; the
  cumulative windows are re-checked when the approval is presented. Every
  decision is audit-logged with `amount`, `agentId` and `approverId`.
- **Settlement evidence (T-319).** Every executed spend (policy-allowed
  and upstream succeeded) appends a `settlement` entry to the hash chain:
  provider payment/transaction id (or `null` plus the reason none was
  found), amount, currency, the rule ids that allowed it, the approval
  reference, and the decision entry's seq. Failed upstream calls get no
  settlement. Query by payment id via `GET /audit/settlements?paymentId=…`
  (token-gated) or `gateway.getSettlementByPaymentId(id)`.

Spend-gate hardening (SEC-GAP-1): the policy amount is bound to the
payload actually forwarded upstream — a differing execute `amount` vs
payload `amount`/`amount_usd` denies `AMOUNT_MISMATCH`, and a payload-only
amount is judged by policy. Approval records are single-use (`jti`
registry persisted in the store; replay denies `APPROVAL_REPLAYED`).
With an approval key configured, spend requires an explicit host-asserted
`agentId` (`AGENT_ID_REQUIRED` — never derived from the approval record).
`allowedTools: []` denies write/spend instead of allowing everything
(`null` remains unrestricted). Spend writes its intent audit entry before
the upstream call (counted once toward windows; settlement/failure entry
follows). The HTTP server binds `127.0.0.1` unless `HOST` is set.

## Offload heavy processing to InstaBox

The `instabox` provider exposes InstaBox cloud Linux sandboxes
(`https://api.instabox.sh`) so an agent can move heavy processing off the
local machine: create a machine, run a command in it, pause or delete it.
The API key (`ibk_...`) is stored in the vault and sent only as the
`X-API-Key` header; every write tool needs approval, lifecycle calls carry a
fresh `Idempotency-Key`, and `machines.delete` echoes the machine id in
`X-Confirm-Delete`.

```bash
export DIRGHA_INTEGRATION_SECRET=<instabox api key>
dirgha integrations connect instabox heavy-processing
dirgha integrations execute instabox machines.list <connectionId>
dirgha integrations execute instabox machines.create <connectionId> \
  '{"body":{"name":"heavy","vcpus":8,"memMiB":16384}}' --approved
dirgha integrations execute instabox machines.exec <connectionId> \
  '{"pathParams":{"id":"m_..."},"body":{"cmd":"python3 train.py","timeoutSeconds":600}}' --approved
dirgha integrations execute instabox machines.delete <connectionId> \
  '{"pathParams":{"id":"m_..."}}' --approved
```

Tools: `machines.list`, `machines.get`, `usage.get` (read);
`machines.create`, `machines.exec`, `machines.suspend`, `machines.resume`,
`machines.stop`, `machines.start`, `machines.delete` (write, approval
required). InstaBox bills machine runtime while a machine runs (a paused
machine pays disk only), so the approval gate is also the spend control.
`machines.exec` blocks until the command exits (InstaBox allows up to 600 s),
so its catalog entry sets `timeoutMs: 630000`; the gateway never follows a
redirect with credentials attached (`redirect: 'manual'`), and catalog
validation rejects per-tool headers that collide with the credential header.

## HTTP API (summary)

Public (no secrets): `GET /health`, `GET /providers`, `GET /providers/:id`,
`GET /tools/search`, `GET /tools/schemas`.

Token-gated: `POST/GET /connections`, `DELETE /connections/:id`,
`POST /execute`, `GET /oauth/authorize-url`, `POST /oauth/exchange`,
`GET /audit`, `GET /audit/verify`.

`POST /execute` body: `{providerId, toolId, connectionId, args: {pathParams?, query?, body?}, approved?, amount?}`.
Writes without `approved: true` and spend without an in-mandate `amount` are
denied with `403` and an audit entry. Upstream results return in an envelope:
`{ok, result: {ok, status, data, auditSeq, auditHash}}`.

## Catalog

`catalog/providers.json` is declarative data over official REST APIs:
GitHub, Slack, Notion, Gmail, Google Calendar, Google Drive, Linear, Sentry,
Supabase, Vercel, Stripe, HubSpot, PostHog, Resend, Outlook/Microsoft Graph,
GitLab, Jira, Datadog, Grafana and InstaBox.
Regenerate the matrix after any catalog change:

```bash
node scripts/discover.mjs --write   # integrations.csv + docs/catalog-matrix.md
```

## Verification

```bash
npm test
```

Covers vault round-trip/tamper/binding, catalog validation and search,
policy classes (read/write/spend/allow-list/revocation), end-to-end execution
against a mock upstream, encrypted-at-rest storage, OAuth exchange + refresh,
the HTTP API's auth gates, the MCP stdio surface, and the CLI.

## License

Apache-2.0. Providers' APIs and trademarks belong to their owners; this
gateway stores only credentials you supply and calls APIs you authorize.
