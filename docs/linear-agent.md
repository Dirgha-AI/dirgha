# Linear Agent Integration

<!-- evidence: src/integrations/__tests__/linear-agent.test.ts src/integrations/__tests__/linear-signals.test.ts src/integrations/__tests__/linear-oauth.test.ts src/cli/subcommands/__tests__/linear-agent.test.ts src/cli/subcommands/__tests__/linear-agent-activity.test.ts -->

`dirgha linear-agent` connects Dirgha to Linear's Agent Interaction protocol:
it receives `AgentSessionEvent` webhooks, authorizes as a Linear agent
application with OAuth 2.0 (`actor=app`), and can create agent sessions
proactively on an issue or a comment.

## Commands

| Command                              | Purpose                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dirgha linear-agent serve`          | Webhook receiver: verifies `Linear-Signature` and the 60-second timestamp window, emits Agent Activity, and attaches pull request URLs to the session.  |
| `dirgha linear-agent verify`         | Offline check of a captured webhook payload and signature.                                                                                              |
| `dirgha linear-agent auth`           | Prints the `actor=app` authorize URL, scopes, state and app manifest; `--code` exchanges an authorization code for tokens and prints redacted metadata. |
| `dirgha linear-agent activity`       | Preview or emit documented activity content and auth/select agent signals; dry run by default; `--apply` calls Linear.                                  |
| `dirgha linear-agent session create` | Prints the `agentSessionCreateOnIssue` or `agentSessionCreateOnComment` mutation and variables; `--apply` calls Linear.                                 |

Every command that can touch Linear is a dry run by default; only `--apply` on
`activity` and `session create` (and `--code` on `auth`) sends a request.

For issue-prefixed local repository environments and real investigate/implement/test
execution, see [Linear Code environments](./linear-code.md). That explicit CLI runner is
separate from this webhook transport; it does not provision Linear-hosted infrastructure.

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
(`createSessionOnIssue(issueId, { externalUrls })`). Target IDs must be
non-empty; each URL must be absolute HTTP(S) and unique. Labels are optional:
when provided, they must be strings; blank labels become `Link`. Targets,
URLs and labels are trimmed. URLs are also checked for duplicates after
normalization. GraphQL errors are surfaced. `{ sessionId }` is returned with a
trimmed ID only after Linear returns a non-blank ID. An empty URL list is
omitted. From the CLI:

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

## Agent Signals

Dirgha uses Linear's activity signals, not a separate synthetic progress protocol.
`LinearActivityCreateInput` has top-level `signal` and `signalMetadata` fields,
beside `content` — they are **not** inside the activity content. Dirgha emits
`auth`/`select` on elicitation activities; inbound `stop` is a prompt signal and
is acknowledged with a plain response, not an outbound stop signal.

| Signal                | Activity type | Top-level `agentActivityCreate` input                                                    |
| --------------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `auth`                | `elicitation` | `{ signal: 'auth', signalMetadata: { url: AbsoluteURL } }`                               |
| `select`              | `elicitation` | `{ signal: 'select', signalMetadata: { options: [{ value: string, label?: string }] } }` |
| `stop` (inbound only) | Prompt        | Acknowledge through an ordinary `response` activity.                                     |

`buildLinearSignal()` validates absolute HTTP(S) authorization URLs and
non-empty select options. `withLinearActivitySignal()` rejects invalid activity
and signal combinations before any network call. The typed client spreads these
fields beside `content`. Ordinary activities retain their existing input shape.
Only mocked HTTP is covered by automated tests; delivery to a live Linear
agent session has not been claimed or tested here.

From the CLI:

```bash
dirgha linear-agent activity --session <id> --type elicitation \
  --message 'Authorize access?' --signal auth --url https://example.com/oauth
dirgha linear-agent activity --session <id> --type elicitation \
  --message 'Choose a path' --signal select --options 'Plan mode,Build mode'
```

An ordinary response or error activity needs no `--signal` flag:

```bash
dirgha linear-agent activity --session <id> --type response \
  --message 'Stopped' --apply
```

Both command forms above are dry runs without `--apply`, printing machine-readable
`agentActivityCreate` variables. With `--apply`, the shared Linear client
authenticates using `LINEAR_ACCESS_TOKEN` or `LINEAR_API_KEY` and requires a
successful GraphQL mutation.

### User stop handling

The signed `serve` webhook receiver accepts `signal: stop` on prompt activity
shapes (direct `signal` and the legacy `content.signal` shape accepted by the
receiver). It emits one correlated response
acknowledgement, cancels the session's `AbortSignal`, and prevents late normal
responses, errors, pull-request URLs, or follow-up prompts from contradicting
a stop. Concurrent stop deliveries share one acknowledgement promise. Repeated
verified deliveries of the same activity ID replay a successful result, including
each ID that shared an acknowledgement, with a bounded 256-receipt history per
live client. A failed acknowledgement's receipt is removed so a retry can try
again. New prompts that arrive while acknowledgement is in flight share it rather
than starting work. Session state is released after active work and
acknowledgement settle.

The built-in shell handler kills the POSIX process group it created on stop,
escalating to `SIGKILL` after two seconds if termination is ignored; Windows
terminates the shell child directly. Streaming stdout and stderr are each
retained up to 1 MiB; exceeding either limit terminates the command. `--command`
output is never interpreted as a signal parser. `serve --dry-run` prints activities locally
instead of calling Linear. Other programmatic session handlers receive `context.signal` on receiver calls
and must observe it to cancel their own underlying operations; a non-cooperative
handler cannot be forcibly stopped by the receiver.

A locally generated stop acknowledgement acknowledges a whole-session stop,
not the `action` activity that echo instantiates; it is not bound to the
`Stop` toolbar action in the terminal UI. This is Linear-facing session state,
not a replacement for Dirgha's native session ledger.

Reference: [Linear Agent Signals](https://linear.app/developers/agent-signals),
[Agent Activity](https://linear.app/developers/agents), and
[Agent Session webhooks](https://linear.app/developers/agent-interaction).

## Environment

| Variable                | Used by                                               | Purpose                                                                                                        |
| ----------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `LINEAR_WEBHOOK_SECRET` | `serve`, `verify`                                     | Webhook signing secret (override with `--secret-env`)                                                          |
| `LINEAR_ACCESS_TOKEN`   | `serve`, `activity --apply`, `session create --apply` | OAuth access token for the agent application                                                                   |
| `LINEAR_API_KEY`        | `serve`, `activity --apply`, `session create --apply` | API key alternative to the access token                                                                        |
| `LINEAR_CLIENT_ID`      | `auth`                                                | OAuth client id when `--client-id` is omitted                                                                  |
| `LINEAR_CLIENT_SECRET`  | `auth --code`                                         | OAuth client secret (override with `--client-secret-env`, which must start with `LINEAR_` or `DIRGHA_LINEAR_`) |
| `LINEAR_REDIRECT_URI`   | `auth`                                                | Callback URL when `--redirect-uri` is omitted                                                                  |
