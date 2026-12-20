# Desktop SSO with PKCE and a loopback callback (DESK-28)

Status: the protocol, session and UI layers are implemented and tested. The
Tauri host adapters (open the system browser, bind a loopback port, store the
session in an OS keystore) are **not** wired yet; that is recorded under
"Remains" at the end and the default platform fails closed until they are.

## Flow

1. Read the provider document from `<issuer>/.well-known/openid-configuration`
   and refuse it if the `issuer` it names is not the configured one, or if any
   endpoint is cleartext outside loopback (`discovery.ts`, `urls.ts`).
2. Start a single-use loopback listener on `127.0.0.1` with an ephemeral port
   (`ports.ts`, `loopbackNode.ts`). The port is the redirect URI, so nothing
   has to be registered per machine.
3. Mint 32-byte `state` and `nonce` plus a PKCE verifier (S256), and build the
   authorization URL (`authorization.ts`). Protocol parameters cannot be
   overridden by extra parameters.
4. Hand the URL to the system browser through the platform adapter.
5. On the callback, check `state` **before** reading the error or the code.
   Missing state is `invalid_state`; a different state is `state_mismatch`.
6. Exchange the code with the verifier over the injected HTTP client
   (`token.ts`). The provider's `invalid_grant` is `expired_code`.
7. Verify the ID token: RS256 signature against the provider's JWKS, then
   `iss`, `aud`/`azp`, `exp` and `nonce` (`idToken.ts`, `jwks.ts`).
8. Store the session in the injected vault and publish the identity to the UI
   (`session.ts`, `oidcClient.ts`). The snapshot the UI renders contains no
   token.

## Session, refresh and sign-out

- The session is `{issuer, clientId, subject, email?, name?, accessToken,
  refreshToken?, idToken?, tokenType, scope?, issuedAt, expiresAt}` and is
  written only through `SessionVault`. The default vault keeps it in memory
  and the panel says so ("closing Dirgha signs you out").
- `restore()` uses a stored session while it has more than 30 s left, and
  refreshes it otherwise. A relaunch with a valid session performs no network
  request.
- `refresh()` sends the refresh grant, accepts rotation, and persists the new
  tokens. A provider rejection (`invalid_grant`) clears the store and publishes
  `signed-out`; a network failure keeps a still-valid session and publishes a
  `notice` instead.
- `signOut()` posts to `end_session_endpoint` when the provider advertises one
  (best effort, `revoked` reports the outcome) and always clears the local
  session.

## Error states

Every failure is one code with one sentence in `messages.ts`:

| Situation | Code |
|---|---|
| Redirect without our state | `invalid_state` |
| Redirect with a different state | `state_mismatch` |
| Code expired or already redeemed | `expired_code` |
| Provider declined (Deny) | `access_denied` |
| Other provider error | `idp_error` |
| ID token nonce mismatch | `nonce_mismatch` |
| Discovery or claim issuer mismatch | `issuer_mismatch` |
| Wrong audience | `audience_mismatch` |
| Expired ID token | `token_expired` |
| Signature did not verify | `signature_invalid` |
| Cleartext endpoint or embedded credentials | `insecure_endpoint` |
| Unreachable provider / timeout | `network` |
| No loopback listener in this build | `loopback_unavailable` |
| Cannot open a browser in this build | `platform_unavailable` |
| Browser never returned | `loopback_timeout` |
| User cancelled | `cancelled` |
| Vault unavailable | `storage_unavailable` |
| Refresh token rejected on restore | `session_expired` |

## Tests

`desktop/src/features/auth/sso.e2e.test.ts` starts a local fake IdP
(`testing/fakeIdp.ts`) over real sockets: discovery, an authorize endpoint
that checks the PKCE challenge and refuses replays, a token endpoint that
recomputes S256 from the verifier, a JWKS, and a logout endpoint, with ID
tokens signed by a throwaway RSA key. A browser adapter
(`testing/browser.ts`) follows the redirect to the real loopback listener, so
the whole flow runs through the shipped code with no stubs.

Covered: happy path, tampered state, missing state, expired code, wrong nonce,
wrong issuer, Deny, unreachable token endpoint, relaunch restore, refresh with
rotation, refresh rejected, refresh offline with a valid session, sign-out,
sign-out while the provider is unreachable, cancel, no platform adapters, and
an issuer-mismatched discovery document.

`desktop/src/features/auth/sso.test.ts` covers the pieces directly: the
RFC 7636 Appendix B vector, verifier/challenge shape, secure compare, state and
callback rules, endpoint rules, ID token signature/claims negatives, session
parsing, vault failures, and the loopback listener's single-use behaviour and
that it never echoes the callback query.

`desktop/src/features/auth/SignInPanel.test.tsx` renders the panel at 320, 768
and 1440: the controls exist at every width, `data-compact` follows the
narrow-layout breakpoint (720), errors render as `role="alert"`, and no token
shape appears in the DOM.

## Remains

1. **Tauri platform adapter.** Add host commands (or a sidecar) that open a URL
   in the system browser and bind a single-use loopback port, then implement
   `SsoPlatform` over them. Until then the renderer uses
   `createUnconfiguredPlatform()` and refuses sign-in with
   `loopback_unavailable`.
2. **OS keystore vault.** `SessionVault` needs a persistent adapter (OS
   keychain/credential manager) with `persistent: true`; the in-memory vault is
   honest but does not survive a restart.
3. **Mounting.** The panel is a self-contained component with an injected
   client; placing it in onboarding/settings and creating the client from
   `~/.dirgha` configuration is a host change.
4. **Client registration.** The desktop client id and provider issuer still
   come from configuration; no registration UI exists.
5. **ES256.** Only RS256 ID tokens are accepted today; providers that sign with
   ES256 are refused with `unsupported` rather than guessed at.
