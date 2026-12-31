# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts -->

`dirgha linear-agent` connects Dirgha to Linear's Agent Interaction protocol:
it receives `AgentSessionEvent` webhooks, authorizes as a Linear agent
application with OAuth 2.0 (`actor=app`), and can create agent sessions
proactively on an issue or a comment. `signals open` is a narrowly scoped
launch handoff to Linear's native hosted Signals preview (matrix row A12).

## Commands

| Command | Purpose |
|---|---|
| `dirgha linear-agent serve` | Webhook receiver: verifies `Linear-Signature` and the 60-second timestamp window, emits Agent Activity, and attaches pull request URLs to the session. |
| `dirgha linear-agent verify` | Offline check of a captured webhook payload and signature. |
| `dirgha linear-agent auth` | Prints the `actor=app` authorize URL, scopes, state and app manifest; `--code` exchanges an authorization code for tokens and prints redacted metadata. |
| `dirgha linear-agent session create` | Prints the `agentSessionCreateOnIssue` or `agentSessionCreateOnComment` mutation and variables; `--apply` calls Linear. |
| `dirgha linear-agent signals open` | Prints or opens a canonical Signals preview URL. No Signal data is fetched or synthesized. |

Every command that can touch Linear is a dry run by default; only `--apply` on
`session create` (and `--code` on `auth`) sends a request.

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

## Native Signals preview handoff (A12: Refer)

Linear's hosted Signals preview groups recurring customer problems and links
back to source conversations. Dirgha does not copy that UI, collect feedback,
or claim GraphQL access to Signals: its data types are not yet in Linear's
public API/SDK. The Refer slice is therefore only an auditable launch adapter:

```bash
# Prints the launch URL and preview documentation; opens nothing, calls no API.
dirgha linear-agent signals open --workspace your-team --json

# Explicitly launches the native hosted experience in the desktop browser.
dirgha linear-agent signals open --workspace your-team --open

# An existing workspace URL or deep link can be used instead of the slug.
dirgha linear-agent signals open \
  --url 'https://linear.app/your-team/signals?view=customers' --open
```

`--workspace` accepts a URL slug of 1–64 letters, digits, or interior hyphens,
or uses `LINEAR_WORKSPACE` when omitted. `--url` accepts only an HTTPS URL whose
host is exactly `linear.app`, with no embedded credentials or non-default port.
Specify exactly one of these inputs. Without `--open`, the command only prints the handoff; desktop
launch is opt-in and uses an OS argument array rather than a shell command.

The JSON contract reports `availability: "hosted_preview"`,
`mode: "launch_only"`, and `data_access: "not_available_in_public_sdk"` so
automation cannot mistake this for a read API. No fake Signal records or counts
are returned. Automation can find preview availability and product information
[official Signals page](https://linear.app/signals). Workspace access and
preview availability remain Linear controls. Opening a browser does not assert
that the operator has access to the selected workspace.

## Environment

| Variable | Used by | Purpose |
|---|---|---|
| `LINEAR_WEBHOOK_SECRET` | `serve`, `verify` | Webhook signing secret (override with `--secret-env`) |
| `LINEAR_ACCESS_TOKEN` | `serve`, `session create --apply` | OAuth access token for the agent application |
| `LINEAR_API_KEY` | `serve`, `session create --apply` | API key alternative to the access token |
| `LINEAR_CLIENT_ID` | `auth` | OAuth client id when `--client-id` is omitted |
| `LINEAR_CLIENT_SECRET` | `auth --code` | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI` | `auth` | Callback URL when `--redirect-uri` is omitted |
| `LINEAR_WORKSPACE` | `signals open` | Workspace URL slug when `--workspace` is omitted |
