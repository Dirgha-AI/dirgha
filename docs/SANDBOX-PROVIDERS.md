# Remote sandbox providers, egress and per-session secrets

This document describes the DI8 remote sandbox slice in
`src/safety/sandbox/`:

- `remote.ts` — provider-agnostic lifecycle contract and capability
  descriptors (`create`, `exec`, `upload`, `download`, `snapshot`, `status`,
  `destroy`, plus optional `openBrowser` and a redacted `events()` journal).
- `remote-http.ts` — generic HTTP provider adapter with an injectable
  `fetchImpl` and no network access at import time.
- `remote-fake.ts` — in-process fixture provider for tests. It is explicitly
  test-only and provides **no real isolation**; its descriptor reason says so.
- `egress.ts` — domain allowlist/proxy policy and metadata-endpoint blocking.
- `secrets.ts` — per-session short-lived secret broker and redaction.

## Contract and capabilities

Every adapter exposes `provider`, pinned `region`, `capabilities()`,
`available()` and `describe()`. Capabilities include `isolationTier`
(`process` | `container` | `microvm` | `unavailable`), `fsIsolation`,
`networkDeny`, `egressAllowlist`, `egressProxy`, `secrets`, `snapshot`,
`browser`, `gpu`, `arm`, `persistentVolumes` and `regionPinning`.

**Region pinning.** A region is configured on the adapter and validated
(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`). `create()` rejects a different or
malformed requested region, snapshot/status responses that report another
region are rejected, and the HTTP adapter deletes a sandbox created in the
wrong region.

**Honest unavailable.** When the provider endpoint/credentials/region are
missing or the provider is disabled, `describe()` returns `available: false`
with a reason and every lifecycle method throws
`RemoteSandboxUnavailableError` before any request. There is no silent local
fallback.

### Generic HTTP provider wire shape

The generic HTTP adapter calls an operator-configured base URL:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/sandboxes` | create (`region`, `image`, `cwd`, `ttlSeconds`, `egress`, `browser`, `labels`) |
| `POST` | `/v1/sandboxes/:id/secrets` | inject materialized secrets once, sandbox-scoped |
| `POST` | `/v1/sandboxes/:id/exec` | execute a command (`command`, `cwd`, `env`, `stdin`, `timeoutMs`, `pipeSecrets` names) |
| `PUT` | `/v1/sandboxes/:id/files` | upload a file |
| `GET` | `/v1/sandboxes/:id/files?path=...` | download a file |
| `POST` | `/v1/sandboxes/:id/snapshot` | snapshot metadata (`id`, `region`, `createdAt`) |
| `GET` | `/v1/sandboxes/:id` | status |
| `DELETE` | `/v1/sandboxes/:id` | destroy |
| `POST`/`GET`/`DELETE` | `/v1/sandboxes/:id/browser`, `/v1/browser-contexts/:ctx/...` | optional browser context when `capabilities.browser` is true |

Provider API keys are sent only as a bearer header and are redacted from
errors/events. Secrets never appear in create/exec bodies, URLs or events; they
are sent only to the sandbox-scoped secrets endpoint. The adapter is tested
against an in-memory recorded HTTP fixture; live provider integration is not
part of the offline test suite.

## Egress policy

`resolveEgressPolicy()` and `EgressGate` implement:

- `deny-all` (default when no allowlist is supplied) and `allowlist` modes.
- Exact hosts, subdomain wildcards (`*.example.com` matches subdomains, not the
  bare domain or lookalike suffixes), and optional port pinning
  (`api.example.com:443`).
- Strict fail-closed behaviour: an empty allowlist in strict mode resolves to
  `deny-all`; unknown modes and malformed allowlist entries throw
  `EgressPolicyError`.
- Non-http(s) URLs, credential-bearing URLs and malformed URLs are denied.
- Unconditional metadata blocks even if allowlisted: `169.254.0.0/16`
  (including `169.254.169.254` and `169.254.170.2`), `100.100.100.200`,
  `192.0.0.192`, IPv6 `fe80::/10`, `fd00:ec2::254`, IPv4-mapped IPv6 forms,
  and well-known metadata hostnames such as `metadata.google.internal`,
  `metadata.goog`, `instance-data` and `instance-data.ec2.internal`.
- Egress error messages include only the host and reason, never URL query
  strings.
- `proxyEnv()` returns `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (and lowercase
  variants) with an empty `NO_PROXY` for operator-proxied sandboxes.

Adapters enforce the gate before sandbox network commands and browser
navigation. The in-process fixture provider also supports a local loopback HTTP
fixture in tests, proving allowed fetches work while disallowed domains and
metadata endpoints are blocked before any request is made.

## Per-session secrets

`SecretBroker` issues short-lived leases scoped to one sandbox/session id:

- Generated 256-bit values when no explicit value is supplied.
- Default TTL 5 minutes, capped at 1 hour; expired leases refuse
  `materialize()` with `SecretExpiredError`.
- Injection modes: `env` (valid env var name), `file` (absolute safe path,
  mode `0600`) and `pipe` (named pipe payload).
- Redaction replaces raw, URL-encoded, base64, base64url and hex forms in
  stdout/stderr, downloads, error strings, events and nested JSON-like values
  (`redact` / `redactDeep`). Secret values are never included in
  `describe()`, snapshots or event details.
- `destroy()` clears secret material and removes the lease; sandbox destroy
  calls it, so secrets do not outlive the sandbox.

The fixture provider and HTTP adapter integrate the broker so outputs and
errors crossing the adapter boundary are redacted, and `http-get-secret`
fixtures verify exfiltration to disallowed hosts/metadata is blocked while
allowed responses are still redacted.

## Browser sandbox

`RemoteSandboxAdapter.openBrowser?()` returns an isolated browser context with
`navigate`, `getCookies`, `setCookie` and `close`. The fixture provider keeps
cookies per context, applies the sandbox egress gate before navigation, redacts
response bodies, and closes contexts on `close()`/`destroy()`. The default
generic HTTP provider honestly reports `browser: false` and rejects browser
requests unless configured to support them.

## Limits and remaining work

- The in-process fixture provider is a test double; it is not a security
  boundary. Real remote providers still need their own isolation, region and
  data-residency assurances, and a live-provider integration test gated behind
  explicit credentials.
- The local runner/CLI process sandbox remains the bwrap/Seatbelt tier; the
  remote adapter is not yet selected automatically by `CommandExecutor` or the
  CLI `--sandbox` flag.
- No microVM tier, no real provider credential vault, and no cross-region
  migration are implemented in this slice. Snapshot restore is not part of the
  DI8 contract (snapshot metadata only).
