# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts -->

`dirgha linear-agent` connects Dirgha to Linear's Agent Interaction protocol:
it receives `AgentSessionEvent` webhooks, authorizes as a Linear agent
application with OAuth 2.0 (`actor=app`), and can create agent sessions
proactively on an issue or a comment.

## Commands

| Command | Purpose |
|---|---|
| `dirgha linear-agent serve` | Webhook receiver: verifies `Linear-Signature` and the 60-second timestamp window, emits Agent Activity, and attaches pull request URLs to the session. |
| `dirgha linear-agent verify` | Offline check of a captured webhook payload and signature. |
| `dirgha linear-agent auth` | Prints the `actor=app` authorize URL, scopes, state and app manifest; `--code` exchanges an authorization code for tokens and prints redacted metadata. |
| `dirgha linear-agent session create` | Prints the `agentSessionCreateOnIssue` or `agentSessionCreateOnComment` mutation and variables; `--apply` calls Linear. |
| `dirgha linear-agent activity publish` | Validates an activity and prints its id-returning mutation; `--apply` publishes it to an existing agent session. |

Commands that publish Linear mutations are dry-run by default; `--apply` is required on `session create`
and `activity publish`. `auth` sends its token request only with `--code`.

## Dirgha-only Activity API

`createLinearAgentClient(...).createActivity(...)` publishes validated thought, action, elicitation,
response and error activities through `agentActivityCreateId` and resolves with the nonempty
`activityId` returned by Linear. There is no hard-coded event id: Linear owns the server receipt.
Invalid content, HTTP or GraphQL errors, `success !== true`, and a missing returned id fail the
promise. JSON inputs bypassing TypeScript callers are validated at the transport boundary.

- `thought`, `elicitation`, `response` and `error` require a nonempty `body` string of at most
  250,000 characters. `prompt` is an inbound signal type, not an emitted activity.
- `action` requires a nonempty `action` and a `parameter` string. `result` is an optional string;
  the optional result has the same 250,000-character bound. Use an empty-string `parameter` when
  there is no parameter. Neither field accepts an object.
- `activityId`, if supplied, is a caller-generated UUID v4 used as the mutation's idempotency id.
  It is distinct from the ID returned by Linear.
- `ephemeral: true` is available only for thought and action. An absent `ephemeral` field is
  distinct from explicit `false`; neither reports a guessed server value.

`dirgha linear-agent activity publish --session SESSION --body-file activity.json [--type TYPE]
[--activity-id UUID_V4] [--ephemeral] [--apply] [--json]` exposes the same validation to shell
callers. The body file must be a JSON object and either provides `type` or is paired with
`--type`; supplying both is refused. Use exactly one JSON activity per invocation. JSON is the
only source of activity content, so credentials cannot double as `--body`, `--action`,
`--parameter` or `--result` values. Credentials are read from the `LINEAR_*` variables above;
the activity command rejects `--api-key` and `--webhook-secret` before reading input, even when
the shared parser recognizes those flags for other commands.

Without `--apply`, the command performs no network request and prints the mutation and variables
for inspection (`dry_run: true` in JSON). `--apply` requires a real token or API key and prints
only the actual returned activity id and validated session id, not the authorization header.
`--session` is an existing `agentSession.id`, not a placeholder; probing a live session is an
explicit live test with your own credentials and is not done by offline tests.

Example body file:

```json
{
  "type": "action",
  "action": "search",
  "parameter": "checkout regression",
  "result": "Searching the issue history."
}
```

The command publishes to an existing session; it neither creates a session nor runs an agent.
Session status projection, signal selection, and interaction content construction have different
owners and are not inferred by this transport.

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
`agentActivityCreateId`:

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
| `LINEAR_ACCESS_TOKEN` | `serve`, `session create --apply`, `activity publish --apply` | OAuth access token for the agent application |
| `LINEAR_API_KEY` | `serve`, `session create --apply`, `activity publish --apply` | API key alternative to the access token |
| `LINEAR_CLIENT_ID` | `auth` | OAuth client id when `--client-id` is omitted |
| `LINEAR_CLIENT_SECRET` | `auth --code` | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI` | `auth` | Callback URL when `--redirect-uri` is omitted |
