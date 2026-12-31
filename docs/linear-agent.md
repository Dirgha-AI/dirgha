# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts src/cli/subcommands/__tests__/linear-assistant.test.ts -->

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
| `dirgha linear-agent ask` | Native model-backed Q&A, bounded actions, summaries and drafts. |

Transport commands remain dry-run by default. `serve` normally calls Linear to
publish Agent Activity; opt into local delivery with `--dry-run`. The native
assistant itself is read-only by default; details are below.

## Native assistant

```bash
# Answer from the fixed local workspace. No shell, filesystem writes or network.
dirgha linear-agent ask "What does the webhook verify?" --cwd /path/to/dirgha

# Summarize or draft without modifying files or Linear state.
dirgha linear-agent ask "Summarize the implementation" --mode summary
dirgha linear-agent ask "Draft a response to this issue" --mode draft --json

# Explicitly permit tracker access; mutations require BOTH flags.
dirgha linear-agent ask "Set ABC-123 in progress" --mode action \
  --allow-network --execute

# Run the same assistant through the signed webhook receiver.
dirgha linear-agent serve --native --dry-run --mode question
```

Native mode uses Dirgha's configured provider, model and real agent/tool loop.
It supports repository reads, bounded Linear issue reads, status/priority/
assignee updates and issue comments; it is not a general Linear workspace
search or a claim of full Linear Agent platform parity. `--cwd` is configured
by the operator, never by webhook content. Conversation history is retained
per session, repeated prompts are serialized, and stop events abort the active
turn without permanently disabling later prompts.

`--allow-network` permits bound Linear reads only when explicitly enabled;
there is no arbitrary URL-fetch or shell tool. `--execute` permits permitted
Linear issue updates and comments. Tracker mutations require both.
`summary` and `draft` force mutations off, but can read an explicitly named
issue with `--allow-network`. `--dry-run` prevents all Linear API access,
including reads. Every action is checked through Dirgha's headless permission
engine; unknown tools, secret files and paths outside the workspace remain
refused. `--json` reports observed actions alongside the one-shot response;
its `dry_run` field is true when Linear API access is disabled.

Without `--native`, the existing echo (or explicit shell-command) handler is
unchanged. Native mode and `--command <program>` are mutually exclusive. A
`stopped` delivery aborts the native run without publishing a success
response. The verified transport suppresses retries by Linear delivery
identifier (or raw-body digest when no identifier is available), retains
results for one hour, and shares in-flight work. Signatures and timestamps
are always checked first. Graceful shutdown aborts native turns before the
server drains outstanding activity delivery.

For provider configuration use `dirgha models onboard` or
`dirgha linear-agent ask --model <provider/model>`. A model or provider
failure yields an error activity; it never produces a fabricated response.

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
| `LINEAR_ACCESS_TOKEN` | `serve`, `session create --apply` | OAuth access token for the agent application |
| `LINEAR_API_KEY` | `serve`, `session create --apply` | API key alternative to the access token |
| `LINEAR_CLIENT_ID` | `auth` | OAuth client id when `--client-id` is omitted |
| `LINEAR_CLIENT_SECRET` | `auth --code` | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI` | `auth` | Callback URL when `--redirect-uri` is omitted |
