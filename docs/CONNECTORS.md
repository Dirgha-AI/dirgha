# Connectors: provider adapters and event-triggered Avatar routines

The connector layer gives Avatars and agents governed access to six engineering
and observability providers plus InstaBox compute sandboxes, and lets provider
webhooks wake a bound Avatar routine with the same fail-closed guarantees as
direct tool calls.

- **Catalog + gateway:** `packages/integrations/` — declarative tools, credential
  vault (AES-256-GCM), policy gate, hash-chained audit log.
- **Event contract:** `packages/integrations/src/events.mjs` — webhook signature
  verification, payload normalization, dedupe keys.
- **Routine wiring:** `packages/control-plane/src/automations/` — event triggers
  bound to webhook automations (optionally bound to an Avatar), idempotent
  delivery records, and run journal entries.

No live network calls are made by tests: adapters are exercised against mock
fetch fixtures and provider webhook payload fixtures under
`packages/integrations/test/fixtures/connectors/`.

## Providers

| Provider | API base | Auth scheme | Least-privilege scopes | Read actions | Approval-gated write actions |
|---|---|---|---|---|---|
| GitLab | `https://gitlab.com/api/v4` | Bearer token or OAuth (`authorizeUrl`/`tokenUrl` placeholders) | `api` (use `read_api` for read-only connections) | projects list, merge requests list/get, issues list/get, pipelines list/get | merge request create, issue create/comment, pipeline retry |
| Linear | `https://api.linear.app` | `Authorization` header API key or OAuth token (placeholders) | `read`, `write` | viewer, issues search/get, (GraphQL) | issue create/update, comment create |
| Jira | `https://api.atlassian.com` | OAuth Bearer placeholder (`authorizeUrl`/`tokenUrl`) with `cloudId` path param | `read:jira-work`, `write:jira-work` | issues search (JQL)/get, projects list | issue create/comment/transition |
| Datadog | `https://api.datadoghq.com` | `DD-API-KEY` header | `monitors_read`, `events_read`, `logs_read_index_data`, `monitors_write` | monitors list/get, events list, logs query | monitor mute/unmute |
| Sentry | `https://sentry.io/api/0` | Bearer token | `org:read`, `project:read`, `event:read`, `event:write` | projects list, issues list/get, events list | issue update |
| Grafana | `https://grafana.example.com` (replace with your instance URL in an operator catalog copy) | Bearer service-account token | `alerts:read`, `dashboards:read`, `alerts:write`, `annotations:write` | alerts list, alert rules list, dashboards search/get | silence create, annotation create |
| InstaBox | `https://api.instabox.sh` | `X-API-Key` header (API key `ibk_...`) | `machines:read`, `machines:write` | machines list/get, usage | machine create, exec command, suspend/resume/stop/start, delete |

Notes:

- **Writes always require approval.** Every catalog tool with `access: "write"`
  is flagged in its description and denied with `APPROVAL_REQUIRED` (HTTP 403)
  unless the caller passes `approved: true` (or, over MCP, the out-of-band human
  approval token when configured). Catalog validation rejects a write tool whose
  description does not flag approval.
- **Credentials stay in the vault.** Connections are encrypted at rest with
  AES-256-GCM bound to `providerId:connectionId`. Secrets are injected
  server-side, never returned by connection APIs, never written to the audit
  log, and echoed secrets in upstream responses are recursively redacted.
- **Every call is audited.** Allow, deny, network failure and upstream failure
  each append a hash-chained audit entry with argument/result hashes (not raw
  payloads) and an `errorCode` from the shared taxonomy.
- **Datadog application keys.** The single-secret credential maps to
  `DD-API-KEY`; endpoints that also need an application key are an explicit
  deployment extension, not implied here.
- **Jira OAuth exchange.** The catalog carries OAuth placeholder URLs; the
  connecting client is responsible for the Atlassian `audience` parameter and
  resolving the `cloudId` used in tool paths.
- **Grafana self-hosting.** `apiBase` is an example placeholder; self-hosted
  operators provide a catalog copy with their instance URL.
- **InstaBox sandboxes.** Heavy processing is offloaded to InstaBox cloud Linux
  machines: lifecycle calls send a fresh `Idempotency-Key` per request,
  `machines.delete` requires `X-Confirm-Delete` equal to the machine id, and
  every write (create, exec, suspend/resume/stop/start, delete) is
  approval-gated. No webhook events; InstaBox bills machine runtime while a
  machine runs, so the approval gate is also the spend control.

## Error taxonomy

`packages/integrations/src/errors.mjs` classifies upstream failures into one
stable vocabulary, returned on `result.error` and recorded on the audit entry:

| Code | Category | Retryable | Typical trigger |
|---|---|---|---|
| `AUTH_FAILED` | auth | no | HTTP 401 |
| `FORBIDDEN` | permission | no | HTTP 403 |
| `NOT_FOUND` | not_found | no | HTTP 404/410 |
| `VALIDATION` | validation | no | HTTP 400/422 or GraphQL `errors` |
| `CONFLICT` | conflict | no | HTTP 409 |
| `RATE_LIMITED` | rate_limit | yes | HTTP 429 |
| `SERVER_ERROR` | server | yes | HTTP 5xx |
| `NETWORK_ERROR` | network | yes | fetch threw |
| `TIMEOUT` | network | yes | request aborted by timeout |
| `UNKNOWN` | unknown | no | unclassified response |

## Webhook event contract

### Internal events

Provider payloads are normalized to a compact internal event; raw payloads are
never stored in events or run journals, only a SHA-256 `payloadDigest`.

```json
{
  "id": "gitlab:evt-gitlab-mr-1",
  "provider": "gitlab",
  "type": "merge_request.opened",
  "action": "open",
  "dedupeKey": "evt-gitlab-mr-1",
  "occurredAt": "2026-12-19T10:00:00.000Z",
  "resource": { "kind": "merge_request", "id": "42!7", "url": "https://…", "title": "…" },
  "actor": { "id": 3, "name": "Riya Rao" },
  "summary": "Merge request Add connector adapters opened",
  "payloadDigest": "<sha256 hex>"
}
```

<!-- evidence: packages/control-plane/test/connector-event-triggers.test.ts -->
Supported internal event types:

- GitLab: `merge_request.opened`, `merge_request.merged`, `issue.created`,
  `issue.assigned`, `issue.unassigned`, `issue.status_changed`, `pipeline.failed`
- Linear: `issue.created`, `issue.assigned`, `issue.unassigned`,
  `issue.status_changed`, `issue.comment.created`
- Jira: `issue.created`, `issue.assigned`, `issue.unassigned`, `issue.status_changed`
- Datadog: `monitor.alert`, `monitor.recovered`
- Sentry: `error.issue.created`, `error.issue.assigned`, `error.issue.resolved`
- Grafana: `alert.firing`, `alert.resolved`

### Signature verification

| Provider | Header | Mechanism |
|---|---|---|
| GitLab | `X-Gitlab-Token` | Shared secret token (constant-time compare) |
| Linear | `Linear-Signature` | HMAC-SHA256 hex of the raw request body |
| Jira | `X-Hub-Signature` | HMAC-SHA256 hex, `sha256=` prefix, raw body |
| Datadog | `X-Datadog-Webhook-Token` | Shared secret token |
| Sentry | `Sentry-Hook-Signature` | HMAC-SHA256 hex of the raw request body |
| Grafana | `Authorization: Bearer <secret>` | Shared secret token |

Verification fails closed: missing header → `SIGNATURE_MISSING`; wrong value →
`SIGNATURE_INVALID`; missing configured secret → `SECRET_NOT_CONFIGURED`.
HMACs are computed over the exact raw request bytes, not a re-serialized body.

### Dedupe and idempotency

Each provider adapter derives a stable `dedupeKey` (delivery/event UUID headers
when present, otherwise provider resource id + action + timestamp). The
control plane stores deliveries in `automation_event_deliveries` with a
`UNIQUE (trigger_id, provider_event_id)` constraint. A redelivery returns
`200 { status: "duplicate" }` and never queues a second run.

## Configuring a connector-triggered Avatar routine

1. **Create or pick an Avatar** (`POST /api/v1/workspaces/:wid/avatars`) and a
   webhook routine bound to it:

   ```bash
   curl -X POST "$CP/api/v1/workspaces/$WID/automations" \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"name":"MR reviewer","prompt":"Review the new merge request.","triggerType":"webhook","avatarId":"'$AVATAR_ID'"}'
   ```

2. **Subscribe the routine to a provider** (approver role + CSRF for cookie
   sessions). `eventTypes` is optional; omit or pass `[]` to accept every
   mapped event for that provider. The signing secret is returned **once**:

   ```bash
   curl -X POST "$CP/api/v1/workspaces/$WID/automations/$AID/event-triggers" \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"provider":"gitlab","eventTypes":["merge_request.opened"]}'
   ```

   Response includes `trigger`, `signingSecret`, and `webhookPath`:

   ```json
   {
     "trigger": { "id": "aevt_…", "provider": "gitlab", "eventTypes": ["merge_request.opened"], "enabled": true },
     "signingSecret": "<returned once>",
     "webhookPath": "/api/v1/connectors/gitlab/events/aevt_…"
   }
   ```

3. **Point the provider at the webhook URL** `https://<control-plane-host>/api/v1/connectors/<provider>/events/<trigger-id>`
   and configure the matching secret in the provider's webhook settings:

   - GitLab: project/group webhook, Secret token = `signingSecret`; enable
     Merge request / Issue / Pipeline events.
   - Linear: webhook with signing secret = `signingSecret`; select Issue/Comment
     events.
   - Jira: webhook with `X-Hub-Signature` HMAC secret = `signingSecret`; enable
     issue created/updated events.
   - Datadog: webhook integration with custom header
     `X-Datadog-Webhook-Token: <signingSecret>`; send monitor alerts.
   - Sentry: integration webhook with client secret = `signingSecret`; enable
     issue alerts.
   - Grafana: webhook contact point with `Authorization: Bearer <signingSecret>`;
     set the payload to the standard alerting webhook format.

4. **Verify delivery.** An accepted event returns `202` with the normalized
   `event` and queued `run`; the run journal includes an `event.received` entry
   and the event bus publishes `automation.event.triggered`. Unsubscribed
   events and disabled routines return `202 { status: "ignored" }`; bad or
   missing signatures return `401`; unknown trigger/provider returns `404`.

5. **Manage triggers.**
   - `GET /api/v1/workspaces/:wid/automations/:aid/event-triggers` lists
     subscriptions (never secrets).
   - `POST …/event-triggers/:tid/rotate-secret` issues a new secret and returns
     it once; the old secret stops verifying immediately.
   - `DELETE …/event-triggers/:tid` removes the subscription and its delivery
     history (cascade).
   - Signing secrets are stored AES-256-GCM encrypted under
     `DIRGHA_MASTER_KEY`; only a SHA-256 hash is indexed, and the plaintext is
     never returned after creation/rotation.

## Writes from routines

Event-triggered routines execute through the durable runner with the bound
Avatar's instructions/model. Any connector write tool they call still goes
through the integrations gateway policy gate: `APPROVAL_REQUIRED` without a
recorded human approval, allow-listed tools only when the connection has an
allow-list, and every decision appended to the hash-chained audit log.

## Literature connectors (science deep research)

Separate from the six provider adapters above. The Science `research` verb
queries three public literature APIs, Europe PMC, arXiv and OpenAlex, over
standard-library `urllib` in the science package. They are read-only public
search endpoints, so they have no vault entry, no approval gate and no audit
entry here; the guarantee is different, because every quote is verified against
the archived text rather than trusted from a provider response. The verb, its
flags and its exit codes are written up in the science repository's deep
research document and packaged for agents as the `research-with-citations`
built-in skill.

## Tests

```bash
# Connector adapters, fixtures, error taxonomy, vault/approval/audit, event contract
node --test packages/integrations/test/connectors.test.mjs packages/integrations/test/events.test.mjs

# Control-plane event-triggered routines + existing automation/coverage suites
node --test packages/control-plane/test/connector-event-triggers.test.ts \
  packages/control-plane/test/automations.test.ts \
  packages/control-plane/test/avatar-automation-binding.test.ts \
  packages/control-plane/test/route-coverage.test.ts
```
