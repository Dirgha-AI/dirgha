# SAML 2.0 SSO setup

The control plane is a SAML 2.0 **service provider** for SP-initiated Web
Browser SSO. It redirects the browser to the identity provider with an
AuthnRequest (HTTP-Redirect binding), receives the signed Response at its
Assertion Consumer Service (HTTP-POST binding), validates the assertion and
issues the same browser session and CSRF cookie that password and OIDC login
use.

The implementation is dependency-free: XML parsing, Inclusive and Exclusive
XML Canonicalization 1.0, and XMLDSig verification use Node's built-in
`node:crypto` and `node:zlib` only. The code lives in
`packages/control-plane/src/auth/saml.ts`, `saml-routes.ts`, `saml-config.ts`
and `saml-xml.ts`; the tests are `packages/control-plane/test/saml.test.ts`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/auth/saml/metadata` | Service-provider metadata (`EntityDescriptor` XML). Public; returns `404` when SAML is not configured. |
| GET | `/api/auth/saml` | Mints a single-use RelayState and AuthnRequest ID, stores the attempt, sets the browser state cookie and redirects to the IdP's HTTP-Redirect `SingleSignOnService`. Accepts `?redirect=/path` for a same-origin post-login destination. |
| POST | `/api/auth/saml/acs` | Assertion Consumer Service. Accepts `SAMLResponse` and `RelayState` as `application/x-www-form-urlencoded`, validates the Response/Assertion, claims the assertion ID once, resolves the account and sets the session cookies. |

`GET /api/v1/auth/providers` reports `saml: true` when the provider is
configured, and `/.well-known/dirgha.json` reports `auth.saml`.

## Configuration

Every value comes from the environment. The provider stays disabled — all
three routes return `404` — until the SP entity id, the ACS URL and either an
IdP metadata URL or inline metadata XML are present. A malformed URL or
certificate disables the provider rather than guessing.

| Variable | Required | Meaning |
|---|---|---|
| `SAML_ENTITY_ID` | yes | Service-provider entity id, e.g. `https://console.example.com/api/auth/saml/metadata`. Must be a single URI without whitespace. |
| `SAML_ACS_URL` | yes | Service-provider Assertion Consumer Service URL, e.g. `https://console.example.com/api/auth/saml/acs`. Must be `https` (loopback `http` is accepted for local development). |
| `SAML_IDP_METADATA_URL` | one of the two | URL of the IdP metadata XML. Must be `https` (loopback `http` allowed for local development). Fetched lazily and cached for `SAML_METADATA_TTL_SECONDS`, with a bounded stale grace window if a refresh fails. |
| `SAML_IDP_METADATA_XML` | one of the two | Inline IdP metadata XML. Takes precedence over `SAML_IDP_METADATA_URL` when both are set. |
| `SAML_IDP_CERTIFICATE` | no | IdP signing certificate as PEM or base64 DER; comma-separated or multiple PEM blocks are accepted for rotation. When set, it is the only trust anchor used. When unset, the signing certificate(s) come from the metadata's `KeyDescriptor use="signing"`. |
| `SAML_GROUP_ATTRIBUTE` | no | Attribute carrying group names. Default `groups`. Matches `Name` or `FriendlyName`; values may be repeated or space/comma-delimited. |
| `SAML_EMAIL_ATTRIBUTE` | no | Attribute carrying the email address. When unset, common names (`email`, `mail`, `emailAddress`, the `urn:oid:0.9.2342.19200300.100.1.3` OID and the WS-Federation email claim) are tried, then the NameID if it is an email address. |
| `SAML_NAME_ATTRIBUTE` | no | Attribute carrying the display name. When unset, `displayName`, `name`, `cn`, the `urn:oid:2.16.840.1.113730.3.1.241` OID and the WS-Federation name claim are tried, then the email local part. |
| `SAML_ROLE_MAP` | no | JSON object of group name to `admin`, `approver` or `viewer`. `owner` is refused. Default `{}`. |
| `SAML_DEFAULT_ROLE` | no | Role when no mapped group matches. Only `approver` or `viewer` are accepted; default `viewer`. |
| `SAML_REQUIRED_GROUPS` | no | Comma-separated groups a user must belong to for SSO-owned access; a user outside all of them loses SSO-owned access. |
| `SAML_WORKSPACE` | no | Workspace slug or id SSO grants membership into. Unset leaves membership to the workspace API. |
| `SAML_METADATA_TTL_SECONDS` | no | Metadata cache lifetime. Default `300`. |

The IdP metadata must contain exactly one `EntityDescriptor` (or an
`EntitiesDescriptor` with exactly one entity), one `IDPSSODescriptor` that
supports `urn:oasis:names:tc:SAML:2.0:protocol`, and an HTTP-Redirect
`SingleSignOnService`. A metadata document that advertises only the HTTP-POST
binding for AuthnRequests is refused.

Example (placeholders only — never commit a real certificate or private key):

```bash
export SAML_ENTITY_ID=https://console.example.com/api/auth/saml/metadata
export SAML_ACS_URL=https://console.example.com/api/auth/saml/acs
export SAML_IDP_METADATA_URL=https://idp.example.com/realms/dirgha/protocol/saml/descriptor
export SAML_IDP_CERTIFICATE="$(cat /run/secrets/idp-signing-cert.pem)"
export SAML_ROLE_MAP='{"dirgha-approvers":"approver","dirgha-admins":"admin"}'
export SAML_WORKSPACE=acme
export DIRGHA_SECURE_COOKIES=1
```

Register the SP with the IdP using the metadata endpoint:

- **Entity ID / SP entity id:** the value of `SAML_ENTITY_ID`.
- **Assertion Consumer Service URL:** the value of `SAML_ACS_URL`, binding
  `urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST`.
- **NameID format:** `urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress`
  (the AuthnRequest asks for it; any NameID is accepted as the subject, but an
  email attribute or an email-shaped NameID is required to resolve the account).
- **Signing:** sign the Assertion, the Response, or both. At least one must be
  signed; unsigned assertions are refused. SHA-256 (or stronger) is required;
  SHA-1 signatures and digests are refused. The SP metadata advertises
  `WantAssertionsSigned="false"` because either a signed Assertion or a signed
  Response is accepted.
- **Attributes:** send an email attribute, a display-name attribute and a
  groups attribute (or configure the attribute names above).

## What the ACS validates

Every check fails closed; no account or session is created on a refusal.

1. **RelayState and browser binding.** `RelayState` must match the
   `dirgha_oauth` HttpOnly cookie, and its SHA-256 must name an unconsumed,
   unexpired `oauth_states` row issued for `saml`. The row is consumed
   atomically, so a replayed callback fails. The row's `nonce` is the
   AuthnRequest ID.
2. **Response structure.** The payload must be a SAML 2.0 `Response` with
   `Version="2.0"`, a valid `IssueInstant` not in the future beyond 60 seconds
   of clock skew, a `Success` status code, a matching Response `Issuer`, and
   exactly one `Assertion`. A `Destination` or `InResponseTo` present on the
   Response must match this ACS URL and this sign-in request.
3. **XML signature.** The Assertion and/or Response must carry a direct-child
   `ds:Signature`. The signature must reference exactly the element it signs
   (`URI="#<ID>"`), use the enveloped-signature transform followed by
   Inclusive or Exclusive XML Canonicalization 1.0, use SHA-256/384/512, and
   verify against a configured IdP certificate. Duplicate `ID` attributes
   anywhere in the document are refused, as are multiple Assertions, unknown
   transforms, comments canonicalization and SHA-1.
4. **Assertion fields.** `Version="2.0"`, a usable `ID`, `IssueInstant` not in
   the future, and an `Issuer` equal to the metadata entity id.
5. **Subject.** A non-empty `NameID` and at least one valid bearer
   `SubjectConfirmation`: `SubjectConfirmationData` must name this request in
   `InResponseTo`, this ACS URL in `Recipient`, and a `NotOnOrAfter` in the
   future (60-second skew).
6. **Conditions.** `Conditions` must carry an `AudienceRestriction` whose
   `Audience` includes `SAML_ENTITY_ID` (every restriction must match), and its
   `NotBefore`/`NotOnOrAfter` must be satisfied with 60-second skew.
7. **Single-use assertion ID.** The assertion ID is inserted into
   `saml_assertions` with a primary key before the account is resolved. A
   second assertion with the same ID — even inside a fresh Response with a new
   `InResponseTo` — is refused with `401 saml_assertion_replayed`. The ledger
   row is kept until the assertion's acceptance window closes (its
   `NotOnOrAfter` plus the 60-second clock skew); expired rows are pruned when
   the next assertion is claimed.
8. **Account and role mapping.** The account is resolved by the SAML identity
   (`provider = "saml"`, `provider_user_id = "<IdP entity id>#<NameID>"`), then
   by verified email, then created. Group values map to `admin`, `approver` or
   `viewer` through `SAML_ROLE_MAP`; `owner` is never granted from a claim, a
   hand-set role is never overwritten, and `SAML_REQUIRED_GROUPS` removes
   SSO-owned access when a user is outside every required group. The membership
   grant is recorded in the same `oidc_role_grants` table OIDC uses.
9. **Session and step-up.** The session is issued through the same
   `issueSession` path as password and OIDC login, with the same
   `dirgha_session` / `dirgha_csrf` cookies and redirect rules. A fresh SAML
   session does **not** carry approval step-up: high-risk approvals still
   require `POST /api/v1/auth/step-up` with the account password or a fresh
   TOTP code (or the env-gated WebAuthn step-up proof). SAML login is not
   counted by the password failed-login lockout, exactly like OAuth/OIDC.

## Cookie and TLS note

The ACS is a cross-site `POST` from the IdP. The state cookie is
`SameSite=None; Secure` when `DIRGHA_SECURE_COOKIES=1` and `SameSite=Lax`
otherwise. Set `DIRGHA_SECURE_COOKIES=1` behind TLS in any deployment where the
IdP is on a different site; without it a browser will not send the state cookie
on the cross-site POST and the ACS refuses with `400`. Local development on
`localhost`/`127.0.0.1` is same-site and works with the default.

## Error codes

| Status | Code | Meaning |
|---|---|---|
| 404 | `not_found` | SAML is not configured on this deployment. |
| 400 | `invalid_request` | Missing `SAMLResponse`/`RelayState`, RelayState/cookie mismatch, unknown/used/expired state, state issued for another provider, or state without a request id. |
| 400 | `saml_response_invalid` | Malformed base64/XML, non-Response payload, non-success status, missing/multiple Assertions, or a Response-level field problem. `details.reason` is one of `malformed_base64`, `too_large`, `malformed_xml`, `not_a_response`, `malformed_response`, `issue_instant_in_future`, `status_not_success`, `no_assertion`, `multiple_assertions`. |
| 401 | `saml_assertion_invalid` | Signature, digest, issuer, audience, destination, recipient, `InResponseTo`, validity window, duplicate ID or algorithm refusal. `details.reason` is one of `unsigned`, `signature_invalid`, `digest_mismatch`, `reference_mismatch`, `duplicate_id`, `expired`, `not_yet_valid`, `audience_missing`, `audience_mismatch`, `in_response_to_missing`, `in_response_to_mismatch`, `recipient_missing`, `recipient_mismatch`, `destination_mismatch`, `issuer_mismatch`, `subject_missing`, `subject_confirmation_missing`, `subject_confirmation_invalid`, `issue_instant_in_future`, `unsupported_algorithm`, `malformed_signature`, `malformed_assertion`. |
| 401 | `saml_assertion_replayed` | The assertion ID was already consumed. |
| 403 | `saml_email_missing` | The assertion carries no usable email address. |
| 409 | `saml_workspace_missing` | `SAML_WORKSPACE` does not name an existing workspace. |
| 502 | `saml_provider_unavailable` | Metadata fetch/parse failed, no signing certificate is available, or the IdP metadata is unusable. |
| 429 | `rate_limited` | Start or ACS rate limit exceeded (20 starts/min and 60 responses/min per TCP peer address). Behind a reverse proxy all clients share the proxy's bucket unless the proxy preserves client addresses. |

## What is not implemented

- **IdP-initiated SSO.** Every sign-in must start at `GET /api/auth/saml` so
  the AuthnRequest ID and RelayState exist; an unsolicited Response has no
  `InResponseTo` to validate and is refused.
- **Single logout (SLO).** Ending the session at the IdP does not end a Dirgha
  session; the session ends by logout or expiry, as with OIDC providers that do
  not advertise back-channel logout.
- **Encrypted assertions or names.** Only signed XML is accepted.
- **SP-signed AuthnRequests.** The metadata advertises
  `AuthnRequestsSigned="false"`; the redirect relies on TLS.
- **Artifact binding, HTTP-POST AuthnRequest binding, SHA-1, and XML
  canonicalization with comments.** These are refused rather than guessed at.

## Tests

```bash
cd packages/control-plane
node --test --test-reporter=spec test/saml.test.ts
npm run typecheck
```

The suite generates a throwaway self-signed IdP certificate at runtime (no key
material is committed) and covers the happy path, Response-signed and
Assertion-signed assertions, RSA and ECDSA signatures, inclusive and exclusive
canonicalization, whitespace preservation, attribute and role mapping,
`SAML_REQUIRED_GROUPS`, expired / not-yet-valid / unsigned / wrong-audience /
wrong-recipient / wrong-issuer / wrong-`InResponseTo` / tampered / duplicate-ID
/ replayed assertions (including replay inside the clock-skew window),
reference and transform refusals, RelayState replay, secure state-cookie flags,
metadata URL fetching, redirect refusal, TTL refresh and stale grace, certificate
rotation, and the unconfigured state.

<!-- evidence: packages/control-plane/test/saml.test.ts -->
