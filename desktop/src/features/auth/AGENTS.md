# Desktop SSO (DESK-28)

Instructions for anyone — human or agent — changing the desktop sign-in
module. Read this before editing `desktop/src/features/auth/`.

## What the module is

The desktop half of enterprise SSO: an OpenID Connect relying party that runs
in the shell, using the authorization-code flow with PKCE. It signs in against
any standards-compliant provider (discovery, JWKS, token and end-session
endpoints are read from the provider document); nothing vendor-specific is
baked in.

## Module map

| File | Responsibility |
|---|---|
| `errors.ts` | The one error vocabulary (`SsoError` + codes). |
| `pkce.ts` | Base64url, verifier/challenge, secure compare, `CryptoAdapter`. |
| `authorization.ts` | Mint state/nonce/PKCE, build the URL, parse and correlate the redirect. |
| `urls.ts` | HTTPS-or-loopback endpoint rules; host shown in the UI. |
| `discovery.ts` | Read and validate the provider document (issuer must match). |
| `httpClient.ts` | The injected transport (`HttpClient`, `postForm`). |
| `token.ts` | Code exchange and refresh; provider rejection vs unreachable. |
| `jwks.ts` | RSA signing keys, cached briefly, refreshed on rotation. |
| `idToken.ts` | Compact-JWS decode, RS256 verification, claim checks. |
| `session.ts` | Session shape, `SessionVault`, expiry skew, identity view. |
| `ports.ts` | `SsoPlatform` (browser, loopback listener, vault); fail-closed default. |
| `loopbackNode.ts` | `node:http` listener on 127.0.0.1, single use. |
| `oidcClient.ts` | The state machine the UI subscribes to. |
| `SignInPanel.tsx` + `.module.css` | The view; identity fields only. |
| `messages.ts` | One sentence per error code. |
| `testing/*` | Fake provider over real sockets, browser adapter, test platform. |
| `testing/fakeIdp.ts` | Provider lifecycle: socket, routes, key ring, request logs. |
| `testing/providerHandlers.ts` | Authorize and token endpoints, mode-driven failures. |
| `testing/providerWire.ts` | Redirect-URI registration and authorize request rules. |
| `testing/keyRing.ts` | Publish/rotate/retire signing keys; `kid` lookup is real. |
| `testing/e2eHarness.ts` | Client + loopback + vault + clock, shared by both e2e suites. |

## Invariants (tests enforce them; do not weaken them)

1. **State is checked before the code.** A redirect without our state is
   `invalid_state`; a different state is `state_mismatch`; the code is only
   read after both pass.
2. **Nonce and signature are both required.** An ID token must verify with
   RS256 against the provider's JWKS, and its `nonce` claim must equal the
   value minted for this request. `none`, HS256 and unknown algorithms are
   refused (`unsupported`).
3. **Discovery is not trusted.** The advertised `issuer` must equal the
   configured one (`issuer_mismatch`), and endpoints must be `https:` (or
   `http:` on a loopback host for tests/development).
4. **Tokens never reach web storage, the DOM or a log.** The vault is the only
   place a token is written, `SsoSnapshot` carries identity fields only, and
   the panel test asserts no token string is rendered.
5. **The loopback listener is single use and local.** It binds `127.0.0.1` on
   an ephemeral port, answers one callback, replies with a page that echoes no
   query parameter, and refuses a replay with 409.
6. **Fail closed.** No platform adapter means `loopback_unavailable`; no
   verifier means `unsupported`; a failed refresh clears the session only when
   the provider rejected it (a network failure keeps a still-valid session).
7. **Sign-out is local first.** The end-session request is best effort; the
   vault is cleared even when the provider is unreachable.

## Rules for changes

- **Keep every module under 400 lines.** If a change pushes a file past that,
  split it along the table above rather than growing it.
- **No new runtime dependencies.** Web Crypto (`subtle`) and `fetch` cover
  hashing, signing and transport; the test provider uses `node:crypto` only.
- **No secrets in tests.** The fake IdP generates a throwaway RSA key per
  suite; there is no fixture credential.
- **Add a test with every error code you add**, then a sentence in
  `messages.ts` — the record there is exhaustive, so a missing sentence is a
  type error.
- Licence: Apache-2.0, matching the repository. No third-party code is copied
  into this module.

## Running the tests

```bash
cd desktop
npx vitest run src/features/auth
npx tsc --noEmit -p tsconfig.json
```

The suite starts real servers on ephemeral loopback ports; it needs no
network access and no credentials.

## Not wired yet

The Tauri host has no command that opens a URL or binds a loopback port, and
no OS keystore adapter. `createUnconfiguredPlatform()` is the default so a
build without that wiring refuses sign-in with a clear code instead of
hanging. Wiring those three host capabilities is the remaining work; see
`docs/release/desktop-sso-oidc.md`.
