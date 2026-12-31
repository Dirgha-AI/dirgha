# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts -->

`dirgha linear-agent` connects Dirgha to Linear's Agent Interaction protocol:
it receives `AgentSessionEvent` webhooks, authorizes as a Linear agent
application with OAuth 2.0 (`actor=app`), and can create and inspect agent
sessions.

## Commands

| Command | Purpose |
|---|---|
| `dirgha linear-agent serve` | Webhook receiver: verifies `Linear-Signature` and the 60-second timestamp window, emits Agent Activity, and attaches pull request URLs to the session. |
| `dirgha linear-agent verify` | Offline check of a captured webhook payload and signature. |
| `dirgha linear-agent auth` | Prints the `actor=app` authorize URL, scopes, state and app manifest; `--code` exchanges an authorization code for tokens and prints redacted metadata. |
| `dirgha linear-agent session create` | Prints the `agentSessionCreateOnIssue` or `agentSessionCreateOnComment` mutation and variables; `--apply` calls Linear. |
| `dirgha linear-agent session status <id>` | Reads Linear's authoritative AgentSession `status`, including `pending` and `stale`. |

Every command that contacts Linear requires `--apply`; session creation and
status queries print their GraphQL request without it. `--code` on `auth`
exchanges an authorization code instead.

## AgentSession lifecycle

Linear, not Dirgha, owns the session state machine. The six statuses covered
by this integration are `pending`, `active`, `error`, `awaitingInput`,
`complete` and `stale`. `agentSessionUpdate` changes only `externalUrls`;
Dirgha never attempts to write a status directly or invent a local stale timer.

`LINEAR_AGENT_SESSION_ACTIVITY_STATUS` records the status projected after a
successfully emitted Agent Activity:

| Activity | Projected status |
|---|---|
| `thought` or `action` | `active` |
| `elicitation` | `awaitingInput` |
| `response` | `complete` |
| `error` | `error` |

A new session is observed through `session status`, normally starting at
`pending`. Each accepted non-stale `created` or `prompted` webhook first emits
a `thought`, making the session active. A `created` or `prompted` event already
carrying the observed `stale` status is acknowledged without running the
callback or emitting an activity, so Dirgha does not locally revive a session
that Linear has retired. A normal outcome emits `response`;
a runner exception emits `error` instead. These projections come from Linear's
latest-activity semantics, not from a separate local copy of session state.

To pause for user input, the session callback returns a structured outcome
rather than a completed response:

```ts
{
  kind: 'awaitingInput',
  summary: 'Which repository should I use?'
}
```

The handler then emits an `elicitation` with that question and reports
`awaitingInput`. The next `prompted` webhook carries the user's reply in its
activity body, resumes work, and can finish with the usual
`{ kind: 'complete', summary }` (or `{ summary }`, which defaults to
`complete`). Existing callback signatures keep their default complete behavior.

`HandleAgentSessionEventResult` exposes `status` plus `statusSource`:
`observed` means Linear returned the state, `projected` means it follows from
an activity Dirgha emitted, and `unavailable` means no trustworthy status is
known. The `onSession` context also carries the optional server status from
the incoming webhook. Observed stale sessions, including accepted `created`
and `prompted` events, remain stale and do not invoke the callback. If an
activity is accepted but a later operation fails, the failure result retains
the last successful activity's projected status and the successful activity
count; it never reports work that failed to reach Linear as completed.

### Reading status

```bash
dirgha linear-agent session status <agent-session-id>
dirgha linear-agent session status <agent-session-id> --json
dirgha linear-agent session status <agent-session-id> --apply
```

Without `--apply`, the command prints the query and variables without reading
credentials or calling the network. With `--apply`, it uses
`LINEAR_ACCESS_TOKEN` or `LINEAR_API_KEY` and posts exactly this read-only
GraphQL query to `https://api.linear.app/graphql`:

```graphql
query AgentSessionStatus($id: String!) {
  agentSession(id: $id) {
    id
    status
  }
}
```

The applied JSON result is `{ dry_run: false, applied: true, operation,
session_id, status, status_source: "observed" }`. It preserves unexpected
non-empty server values for forward compatibility, and rejects missing
sessions and blank statuses rather than reporting a fabricated state.

## OAuth 2.0 (`actor=app`)

Agent applications request `actor=app` with the scopes `read`, `write`,
`app:assignable` and `app:mentionable`. `app:assignable` lets the application
be assigned to issues; `app:mentionable` lets it be mentioned in comments.

Authorize URL parameters:

| Parameter | Value |
|---|---|
| `response_type` | `code` |
| `client_id` | OAuth application client id |
| `redirect_uri` | Callback URL registered on the application |
| `scope` | Comma-separated scopes (default `read,write,app:assignable,app:mentionable`) |
| `state` | Random URL-safe value from `createLinearOAuthState()`; verify with `verifyLinearOAuthState(expected, actual)` (timing-safe) |
| `actor` | `app` |

Token exchange posts `application/x-www-form-urlencoded` to
`https://api.linear.app/oauth/token`:

- `grant_type=authorization_code` with `code`, `client_id`, `client_secret`
  and `redirect_uri` (`exchangeLinearCode`).
- `grant_type=refresh_token` with `refresh_token`, `client_id` and
  `client_secret` (`refreshLinearToken`).

The token response is mapped to `{ accessToken, tokenType, expiresIn, scope,
refreshToken? }`. Non-200 responses, missing `access_token` and invalid JSON
throw `LinearOAuthError` with the HTTP status and OAuth error code; secrets
and tokens are never included in error messages. The GraphQL client sends
OAuth access tokens as `Authorization: Bearer <token>`; API keys are sent as
the bare header value.

## App manifest

`buildLinearAppManifest({ name, description?, redirectUris, scopes? })` returns
the manifest used to register the Linear application:

```json
{
  "name": "Dirgha Agent",
  "description": "Dirgha Agent - Dirgha agent application for Linear.",
  "developer": "Dirgha",
  "scopes": ["read", "write", "app:assignable", "app:mentionable"],
  "redirectUris": ["http://127.0.0.1:8787/callback"],
  "actor": "app",
  "webhookEvents": ["AgentSessionEvent"]
}
```

`webhookUrl` is included when provided. Creating the application in Linear
remains an operator step in Linear's API settings.

## Dry run

```bash
dirgha linear-agent auth \
  --client-id demo \
  --redirect-uri http://127.0.0.1:8787/callback \
  --json
```

Output (one JSON object; `state` is random unless `--state` is passed):

```json
{
  "dry_run": true,
  "actor": "app",
  "client_id": "demo",
  "redirect_uri": "http://127.0.0.1:8787/callback",
  "scopes": ["read", "write", "app:assignable", "app:mentionable"],
  "state": "<43-char base64url>",
  "authorize_url": "https://linear.app/oauth/authorize?response_type=code&client_id=demo&redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback&scope=read%2Cwrite%2Capp%3Aassignable%2Capp%3Amentionable&state=<state>&actor=app",
  "manifest": { "...": "..." }
}
```

Exchanging an authorization code (set `LINEAR_CLIENT_SECRET`, or name another
variable with `--client-secret-env`; the variable name must start with
`LINEAR_` or `DIRGHA_LINEAR_`):

```bash
dirgha linear-agent auth --client-id <id> --code <code> --json
```

Pass `--state <callback-state> --expected-state <saved-state>` to verify the
OAuth state with `verifyLinearOAuthState` before exchanging; a mismatch or a
missing `--state` fails closed without a network call.

The output carries `token_type`, `expires_in`, `scope` and
`access_token: "<redacted>"` (plus `refresh_token: "<redacted>"` when Linear
returns one); raw tokens are never printed.

## Proactive session creation

`createLinearAgentClient()` adds two mutations on the same GraphQL client as
`agentActivityCreate`:

- `createSessionOnIssue(issueId)` sends
  `mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { success agentSession { id } } }`
  with variables `{ input: { issueId } }`.
- `createSessionOnComment(commentId)` sends
  `mutation AgentSessionCreateOnComment($input: AgentSessionCreateOnComment!) { agentSessionCreateOnComment(input: $input) { success agentSession { id } } }`
  with variables `{ input: { commentId } }`.

Both accept optional `externalUrls` in the input
(`createSessionOnIssue(issueId, { externalUrls })`), validate that the id is
non-empty, surface GraphQL errors, and return `{ sessionId }`. From the CLI:

```bash
dirgha linear-agent session create --issue ENG-123 --json
dirgha linear-agent session create --comment <comment-id> --apply --json
```

Without `--apply` the command prints the mutation document and variables and
makes no network call:

```json
{"dry_run":true,"operation":"agentSessionCreateOnIssue","mutation":"mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {\n  agentSessionCreateOnIssue(input: $input) {\n    success\n    agentSession { id }\n  }\n}","variables":{"input":{"issueId":"ENG-123"}}}
```

With `--apply` it uses `LINEAR_ACCESS_TOKEN` or `LINEAR_API_KEY`.

## Environment

| Variable | Used by | Purpose |
|---|---|---|
| `LINEAR_WEBHOOK_SECRET` | `serve`, `verify` | Webhook signing secret (override with `--secret-env`) |
| `LINEAR_ACCESS_TOKEN` | `serve`, `session create --apply`, `session status` | OAuth access token for the agent application |
| `LINEAR_API_KEY` | `serve`, `session create --apply`, `session status` | API key alternative to the access token |
| `LINEAR_CLIENT_ID` | `auth` | OAuth client id when `--client-id` is omitted |
| `LINEAR_CLIENT_SECRET` | `auth --code` | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI` | `auth` | Callback URL when `--redirect-uri` is omitted |
