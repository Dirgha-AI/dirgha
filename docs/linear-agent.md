# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts -->

`dirgha linear-agent` connects Dirgha to Linear's Agent Interaction protocol:
it receives `AgentSessionEvent` webhooks, authorizes as a Linear agent
application with OAuth 2.0 (`actor=app`), and can create agent sessions
proactively on an issue or a comment, and publish Agent API output activities
to a session owned by the authenticated agent application.

## Commands

| Command                                     | Purpose                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dirgha linear-agent serve`                 | Webhook receiver: verifies `Linear-Signature` and the 60-second timestamp window, emits Agent Activity, and attaches pull request URLs to the session.  |
| `dirgha linear-agent verify`                | Offline check of a captured webhook payload and signature.                                                                                              |
| `dirgha linear-agent auth`                  | Prints the `actor=app` authorize URL, scopes, state and app manifest; `--code` exchanges an authorization code for tokens and prints redacted metadata. |
| `dirgha linear-agent session create`        | Prints the `agentSessionCreateOnIssue` or `agentSessionCreateOnComment` mutation and variables; `--apply` calls Linear.                                 |
| `dirgha linear-agent activity <session-id>` | Prints an `agentActivityCreate` request, or publishes thought, response, error, elicitation and action output with `--apply`.                           |

The one-shot `session create` and `activity` commands are dry runs by default.
`--apply` publishes on those commands, while `--code` on `auth` exchanges
tokens. `--apply` cannot be combined with `--dry-run` on `activity`. The
`serve` receiver always binds a local HTTP listener; `--dry-run` uses a
recording client that prevents outbound Linear mutations.

## OAuth 2.0 (`actor=app`)

Agent applications request `actor=app` with the scopes `read`, `write`,
`app:assignable` and `app:mentionable`. `app:assignable` lets the application
be assigned to issues; `app:mentionable` lets it be mentioned in comments.

Authorize URL parameters:

| Parameter       | Value                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `response_type` | `code`                                                                                                                      |
| `client_id`     | OAuth application client id                                                                                                 |
| `redirect_uri`  | Callback URL registered on the application                                                                                  |
| `scope`         | Comma-separated scopes (default `read,write,app:assignable,app:mentionable`)                                                |
| `state`         | Random URL-safe value from `createLinearOAuthState()`; verify with `verifyLinearOAuthState(expected, actual)` (timing-safe) |
| `actor`         | `app`                                                                                                                       |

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
{
  "dry_run": true,
  "operation": "agentSessionCreateOnIssue",
  "mutation": "mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {\n  agentSessionCreateOnIssue(input: $input) {\n    success\n    agentSession { id }\n  }\n}",
  "variables": { "input": { "issueId": "ENG-123" } }
}
```

With `--apply` it uses `LINEAR_ACCESS_TOKEN` or `LINEAR_API_KEY`.

## Agent API output activities

`createLinearAgentClient().createActivity()` publishes activities to an existing
unarchived session. The session's `appUser` must match the agent application's
OAuth actor. It returns `{ activityId }` from Linear, rather than treating a
successful mutation without an activity identity as complete.

`buildLinearAgentActivityCreate()` validates the request and is shared by the
client library and CLI. Use `thought`, `response`, `error` or `elicitation` with
a nonempty Markdown `body`. An `action` requires `action` and `parameter`
strings plus an optional Markdown `result`; `body` is not an action field.
Bodies and results are limited to 250,000 characters, and unknown or misplaced
fields fail instead of being silently dropped. User-owned `prompt` activities
and the `stop` signal are rejected by this output API.

The optional `ephemeral` switch is valid only on thoughts and actions. A
`continue` signal is valid only on responses; `auth` and `select` are valid only
on elicitations and require `signalMetadata`. `auth` metadata must contain a
nonempty HTTP(S) `url`, plus optional `providerName` and a UUID `userId`.
`select` metadata requires 1-100 `options`, each with a nonempty `value` and
an optional nonempty `label`; values and labels are limited to 256 characters.
Other metadata must be JSON objects. An optional `activityId` must be a
caller-supplied UUID v4.
<!-- evidence: src/integrations/__tests__/linear-agent.test.ts -->
The client validates and forwards `contextualMetadata`.
See the [Agent Interaction
reference](https://linear.app/developers/agent-interaction#send-an-activity-to-the-user)
for how Linear presents these activities.

The CLI prints the exact GraphQL document and input without credentials by
default. Supply either `--content` with a JSON object, or `--type` and its
convenience fields. Both forms share the same local validator:

```bash
# Offline dry run: inspect the complete input, no network or credential needed.
dirgha linear-agent activity <session-id> --type thought \
  --body 'Inspecting the issue' --ephemeral --json

# Explicitly publish an action, retaining the server-assigned activity id.
dirgha linear-agent activity <session-id> --type action \
  --action search --parameter 'ENG-123' --result 'Two matching issues' \
  --apply --json

# Full-content form; a response normally completes the turn.
dirgha linear-agent activity <session-id> \
  --content '{"type":"response","body":"Work complete"}' --apply
```

Set `LINEAR_ACCESS_TOKEN` to the installed agent application's OAuth access
token before applying. The client also supports the existing `LINEAR_API_KEY`
transport alternative, but Linear still enforces session ownership and can
reject a credential that does not belong to the application's agent user.
Credentials are required only for `--apply`, never for input validation or dry
runs. GraphQL/HTTP errors are not reported as successful activities.

See the [Agent API SDK installation and tutorial](https://linear.app/developers/agent-api)
and [Agent Interaction reference](https://linear.app/developers/agent-interaction)
for registering and configuring the Linear application. Dirgha supplies the
webhook receiver, OAuth helpers, session creation and output mutation; Linear
owns hosted-agent execution, billing, sandbox resources and internal tool
credentials.

## Environment

| Variable                | Used by                                               | Purpose                                                                                                        |
| ----------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `LINEAR_WEBHOOK_SECRET` | `serve`, `verify`                                     | Webhook signing secret (override with `--secret-env`)                                                          |
| `LINEAR_ACCESS_TOKEN`   | `serve`, `session create --apply`, `activity --apply` | OAuth access token for the agent application                                                                   |
| `LINEAR_API_KEY`        | `serve`, `session create --apply`, `activity --apply` | API key alternative to the access token; Agent API session ownership still applies                             |
| `LINEAR_CLIENT_ID`      | `auth`                                                | OAuth client id when `--client-id` is omitted                                                                  |
| `LINEAR_CLIENT_SECRET`  | `auth --code`                                         | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI`   | `auth`                                                | Callback URL when `--redirect-uri` is omitted                                                                  |
