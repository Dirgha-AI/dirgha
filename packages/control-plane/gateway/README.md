# Dirgha control-plane gateway identity

G2.1 / DAG-F02 is the **identity and binding boundary** for the Python control-plane host. It verifies real asymmetric OIDC / OAuth JWTs, distinguishes interactive users from signed workload credentials, and resolves an exact organization, tenant, root DAG, repository, and role before dispatching an explicitly routed operation.

This is not a finished gateway deployment or an authorization decision receipt. Native DAG storage, proof-of-possession / SPIFFE federation, fused policy-outbox commits, and the selective request-forwarding pipeline remain separate DAG work. Service identity in this slice uses signed workload JWTs. No mTLS header or certificate label is treated as proof here.

## Security contracts

- **Production:** configured issuer HTTPS metadata, pinned JWKS, `kid`, asymmetric signature, issuer, audience, multi-audience `azp`, `iat`, `exp`, optional `nbf`, `jti`, `sub`, explicit allowed scopes, and bounded clock skew are verified. Human and service providers have separate audience/scope configuration and explicit principal kinds. Each issuer has one trust configuration in `OidcAuthenticator`; deployments needing human and service identities must give them distinct issuer configurations and audiences. Service JWTs require `typ: at+jwt`, `client_id == sub`, and no login nonce; workload-shaped tokens are rejected by a human provider. Supported algorithms are `RS256/384/512`, `PS256/384/512`, `ES256/384/512`, and Ed25519 `EdDSA`; the IdP must advertise the selected algorithm. RSA keys are at least 2048 bits. PSS requires digest-length salt.
- **Role confusion:** roles, groups, tenant, organization, repository, and root claims are never permissions. A user subject will not inherit a service binding for the same issuer and subject. Discovery and key fetches are bounded, time-limited HTTPS operations with no redirects and no token-provided key URL. JWKS origins require an explicit trust pin. A JWK's optional `alg`, `use`, and `key_ops` must match the selected verification when present; registered `x5c`, `x5t`, `x5t#S256`, and `x5u` metadata is ignored and never fetched. Discovery may advertise additional unsupported algorithms, but the selected token algorithm must be both supported and advertised. Cached keys expire after five minutes and never substitute for an unavailable refresh of an unknown key; unknown-key refresh is coalesced and rate-limited.
- **Bindings:** for every request, the directory resolves the verified `(issuer, kind, subject)` and requested `(organization, tenant, root DAG, repository)` exactly. Revocation and role changes take effect on subsequent requests. The bundled SQLite binding directory is a small host's durable authority; `BindingDirectory` is the interface for a shared organization directory. In-memory bindings are explicit fixtures/dev configuration, not a general tenant-claim fallback. Its public mapping keys are tuples—`(issuer, kind, subject)` or `(issuer, kind, subject, tenant)`—rather than delimiter-joined strings that could confuse valid subject identifiers. It accepts one root per principal/tenant and rejects conflicting roots instead of discarding a grant.
- **Dispatch:** each route declares method, path, and action; missing actions are denied. `RolePolicy` is an explicit deny-by-default role/action allowlist, not a full Lokahi request decision. The host must enforce per-action command guards, merge/outbox fusion, cross-tenant quotas, and applicable quorum. `application=None` provides an introspection response only, not a DAG command endpoint. Legacy unrelated gateway wrappers are not imported or used as an allow/deny engine.
- **Loopback:** only `profile="local"` accepts a configured opaque local bearer. Every local request must originate from a literal IPv4/IPv6 loopback socket peer. Production OIDC never falls back to this credential. A proxy must supply the actual peer in WSGI `REMOTE_ADDR`; forwarded headers are ignored. Local HTTP discovery is also an explicit test-only exception.
- **Errors/retention:** invalid credentials receive 401; an absent/mismatched/revoked/overprivileged binding receives 403; IdP outage receives 503. A rejected request never receives an authorized app context or reaches the host WSGI callback. Response bodies omit claims and tokens. There is no token, identity cache, audit spool, or claim printout in this slice; retaining revocation state and provider/operator/control-plane audit history is the host's operational responsibility, not deletion of failed authentication evidence.

## Public Python host API

Install this isolated package (Python 3.11+):

```sh
python3 -m venv .work
.work/bin/pip install -e './packages/control-plane/gateway[dev]'
```

The host configures signing providers and the same directory its protected application uses. This example shows the production API; the `StaticTransport` is only its deterministic offline fixture. A normal deployment omits `transport` and the TLS/network devices perform the actual metadata and JWKS fetch.

```python
from dirgha_gateway import (
    IdentityGateway, OidcAuthenticator, OidcProvider, RoleBinding,
    RolePolicy, Route, SqliteBindingDirectory,
)

provider = OidcProvider(
    issuer="https://id.example.com",
    audience="dirgha-control-plane",
    required_scopes=frozenset({"dag.read"}),
)
directory = SqliteBindingDirectory("/srv/dirgha-identity/bindings.db")
# Use an authenticated administrative control-plane operation to seed/update
# bindings. Do not copy tenant or role data out of roaming tokens.
directory.put("https://id.example.com", "user", "alice", RoleBinding(
    organization_id="org.example",
    tenant_id="tenant-a",
    root_dag_id="dag.root-001",
    repository_id="dirgha-ai/dirgha",
    role="viewer",
))

def control_plane(environ, start_response):
    authorized = environ["dirgha.authority"]  # AuthorizedRequest
    # Use authorized.principal and authorized.binding, never inbound identity
    # headers. Feed this contract into the control-plane's existing/typed request
    # pipeline; a successful credential is not an execution certificate.
    body = authorized.principal.canonical_id.encode()
    start_response("200 OK", [("Content-Type", "text/plain")])
    return [body]

gateway = IdentityGateway(
    profile="oidc",
    authenticator=OidcAuthenticator([provider]),
    directory=directory,
    policy=RolePolicy(),  # Declared action/role schema; unknown actions deny.
    routes=[Route("POST", "/v1/boards:query", "read")],
    now=control_plane_clock,  # Integer epoch seconds; internal controller time.
    application=control_plane,
)
```

`gateway` is a real synchronous WSGI callable. It requires `Authorization: Bearer …`, exact `X-Dirgha-Organization-ID`, `X-Dirgha-Tenant-ID`, `X-Dirgha-Root-DAG-ID`, and `X-Dirgha-Repository-ID` request selectors. Supported route placeholders are `{organization_id}`, `{tenant_id}`, `{root_dag_id}`, `{repository_id}`; if both path and header supply a selector they must be byte-equal. Those selectors are still untrusted until the directory verifies the complete binding. HTTP bodies, claims, and a `role` query cannot select identity or permission. Before invoking `control_plane`, the gateway strips authorization/X-Dirgha headers and places `AuthorizedRequest` in `environ["dirgha.authority"]`.

Python hosts with their own HTTP parser can instead call `gateway.authorize(action, {"credential": token, …selectors}, remote_addr=peer)`, which returns `AuthorizedRequest` or raises `GatewayError`. No app callback is skipped as a way of discovering whether a token would be authorized: negative controls run through WSGI and a real consuming callback tracked in `test_gateway.py`.

No public CLI is registered by this slice: there is no operator control-plane server installed yet to put behind it. The provided package does not claim a monolithic HTTP gateway can reproduce unrelated repository wrappers.

## Checks (offline for code and tests)

```sh
export PYTHONPATH="$PWD/packages/control-plane/gateway${PYTHONPATH:+:$PYTHONPATH}"
.work/bin/python -m pytest -q packages/control-plane/gateway/test_gateway.py
(cd packages/control-plane/gateway && ../../../.work/bin/mypy)
GATEWAY_PYTHON="$PWD/.work/bin/python" node --test packages/control-plane/gateway/integration.mjs
```

The Python suite performs real RSA, RSA-PSS, ECDSA, and Ed25519 signing, signature verification, discovery, redirect refusal, numeric-date boundary tests, service/user separation, durable revocation, complete binding and role tests, and WSGI forwarding/non-forwarding. `integration.mjs` imports and uses the package from a separate Node host process, supplies signed test credentials, checks host-visible durable state, then repeats an actual malformed-token attempt and confirms nothing new arrives. No test mocks Clojure/Perl stubs or overwrites a failing test runner; there are none in this boundary.

An offline fresh-restart run needs the package index cache/wheelhouse already present. `pip` wheel downloads are not bundled in source. Create/populate a wheelhouse outside the tree, then use `pip --no-index --find-links WHEELHOUSE` where that is your operations evidence bundle. Production deployments must additionally run real IdP TLS and mTLS (when later supported) conformance and independent exact-request authorization review; OIDC cryptographic identity verification is not an authorization engine.
