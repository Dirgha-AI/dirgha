# Linear Agent app OAuth

Use the application-actor authorization-code flow to request
`app:assignable` and `app:mentionable`. This is separate from a personal
API key or a user-actor OAuth token.

## Prepare an application

Application registration, installation and callback delivery remain actions
in Linear. The CLI does not claim to perform them.

```sh
dirgha linear-agent auth start \
  --client-id "$LINEAR_CLIENT_ID" \
  --client-uri https://app.example.com \
  --redirect-uri https://app.example.com/oauth/linear/callback \
  --webhook-url https://app.example.com/linear/webhook
```

`--dry-run` prints the manifest and URLs without writing files or contacting
Linear. Without it, a `0600` transaction preserves only the checked client,
redirect, scopes, state and PKCE verifier at `~/.dirgha/linear/oauth-pending.json`
(or `--state-file`). The authorization request requires `actor=app` and S256
PKCE. `--scopes` accepts Linear-supported, comma/space-separated scopes; the
default is exactly the two app scopes above.

The private-manifest default permits an HTTP loopback callback. Use
`--distribution public` together with an HTTPS callback for a public app.
The manifest follows Linear's published v1 schema; its agent webhook requests
`AgentSessionEvent`. Open the returned creation and authorization URLs in
Linear to register and authorize the application. These operations are not
implemented or simulated by Dirgha.

## Exchange the returned authorization code

After authorization, provide the exact callback URL, including its `code` and
`state`, to a second invocation:

```sh
dirgha linear-agent auth exchange \
  --state-file ~/.dirgha/linear/oauth-pending.json \
  --callback-url "$RETURNED_CALLBACK_URL" \
  --token-out ~/.dirgha/linear/token.json
```

The handler validates the state, redirect, code and token response before
writing the token. `LINEAR_CLIENT_SECRET` is sent when present for a
server-side client; `--client-secret-env` selects another variable. The
callback code and PKCE verifier are not accepted directly as command options.
Access/refresh token values are never printed. The saved token retains any
provider-supplied expiry and refresh token; expiry is enforced when loaded.
Refreshing or automatically receiving a callback are separate workflows, not
claimed by this command.

Serve signed agent webhooks using that private file:

```sh
LINEAR_WEBHOOK_SECRET=... dirgha linear-agent serve --token-file ~/.dirgha/linear/token.json
```

`LINEAR_ACCESS_TOKEN` takes precedence over the file. An explicit file must
be valid and private even if `LINEAR_API_KEY` is configured. OAuth client,
access-token, API-key and built-in webhook secrets are removed from the shell
session handler's environment.
