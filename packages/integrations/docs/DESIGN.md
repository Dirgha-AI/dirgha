# Design: a governed integration gateway, built from first principles

Dirgha builds open runtime, security, and payment infrastructure for
enterprise agents and robots. Integrations are where an agent stops being a
chat and starts acting — reading mail, opening issues, charging cards. That
makes the integration layer a security product first and a catalog second.

This document records the design. Code lives in `src/`, tests in `test/`.

## First principles

1. **The model is untrusted.** Credentials never enter the model's context.
   The gateway injects them server-side at execution time. Tool results are
   checked for accidental credential echo before they return.
2. **Fail closed.** Unknown provider, tool, connection, or malformed args is
   a denial, not a best effort. An unconfigured gateway token disables
   protected routes instead of opening them.
3. **Discovery over enumeration.** An agent should not carry hundreds of
   tool schemas. Five meta-tools (list providers, search tools, get
   schemas, list connections, execute) find the right tool on demand. This
   pattern is proven by Composio Connect's public design; the gateway behind
   it is ours.
4. **Reads are cheap, writes are approvals, spend is a mandate.** Every tool
   declares an access class. Reads run. Writes require a recorded human
   approval. Spend additionally requires an amount inside a per-connection
   mandate cap — the same shape as Abundance mandates.
5. **Every execution leaves a receipt.** Allow and deny both append to a
   hash-chained audit log over canonical JSON. Altering history breaks the
   chain at a named entry.
6. **Use the platform's crypto, never our own.** AES-256-GCM from Node's
   `node:crypto`, PBKDF-free — the operator supplies a 32-byte key. No
   hand-rolled ciphers, padding, or token comparisons (the verifier use is
   constant-time for equal-length inputs).

## What we reuse (the wheels we did not reinvent)

- **Official REST APIs** of each provider, called directly with the global
  `fetch`. For most providers the official SDK wraps exactly these calls;
  going straight to the documented endpoints removes a dependency layer
  without removing capability.
- **OAuth 2.0 authorization-code + refresh grants** in their standard form:
  the authorize URL and token URL are catalog data; exchange and refresh are
  generic form posts.
- **MCP JSON-RPC** (newline-delimited, `initialize` / `tools/list` /
  `tools/call`) as implemented from the public specification.
- **Node standard library only**: `http`, `crypto`, `fs`, `path`,
  `readline`, `node:test`. `package.json` declares zero dependencies, so
  `npm install` is a no-op and there is no supply chain to audit beyond Node
  itself.
- **Provider quirks stay in one place**: Stripe's form encoding and
  Basic-username secret, GraphQL bodies (Linear), Gmail's `{raw}` messages.
  Each is a few lines in `src/gateway.mjs`, keyed by provider id.

## Architecture

```
catalog/providers.json     declarative tools: method, path, access, params
        |
src/catalog.mjs            validation + keyword search (discovery)
src/vault.mjs              AES-256-GCM, AAD = providerId:connectionId
src/store.mjs              connections (ciphertext only) + audit chain, atomic JSON
src/policy.mjs             fail-closed gate: read / write+approval / spend+mandate
src/gateway.mjs            execute: policy -> refresh -> inject auth -> fetch -> receipt
src/server.mjs             HTTP API (public discovery, token-gated actions)
src/mcp.mjs                MCP stdio server (same gateway, local trust boundary)
src/cli.mjs                operator commands; secrets via env only
```

Data flow for one call: agent picks `providerId.toolId` from search →
gateway loads the connection, decrypts in memory → policy decides → OAuth
refresh if expired → request built (path params, query, JSON or form body)
→ upstream response redacted if it echoes the secret → audit entry appended
→ result returns with the audit sequence and hash.

## Trust boundaries

- **Model ↔ gateway**: the model sees schemas and results, never secrets.
  Approvals are parameters the *operator's* client sets, not model prose.
- **Gateway ↔ provider**: credentials exist only in this hop, injected as
  headers. Responses are treated as untrusted data.
- **Operator ↔ gateway**: HTTP actions require a bearer token
  (`DIRGHA_INTEGRATIONS_TOKEN`), compared in constant time. MCP stdio is a
  local-process boundary; policy still applies in full. Because the `approved`
  flag over MCP would otherwise be model-supplied, the MCP server accepts a
  server-side `DIRGHA_INTEGRATIONS_APPROVAL_TOKEN`: when set, writes/spend
  additionally need that out-of-band human token, which the server's
  environment holds and the model cannot read.
- **Disk**: the store file holds ciphertext and audit hashes only. File
  writes are atomic (tmp + rename) with `0600` where the OS supports it.

## Deliberate v0 limits (named, not hidden)

- **Single-node JSON store.** The store interface is the seam for a future
  storage adapter (SQLite today; no Postgres adapter exists). Multi-replica
  deployments need that swap first.
- **No background syncs yet.** Execution is request/response; inbound
  provider webhooks are signature-verified, normalized and deduped in
  `src/events.mjs` and wired to control-plane Avatar routines (see
  `docs/CONNECTORS.md`). Periodic sync/polling remains future work.
- **OAuth client is generic.** PKCE and provider-specific quirks (notably
  Google's `access_type=offline` for refresh tokens) are the connecting
  client's responsibility; the catalog carries the URLs and scopes.
- **Catalog is hand-curated Tier 0.** Tier 1 expansion follows
  `docs/DISCOVERY.md` and regenerates `docs/catalog-matrix.md`.
- **No per-tool argument validation beyond presence.** Path params are
  checked; body/query schemas are descriptive for the agent. Provider APIs
  remain the validator of last resort, and their errors return in-envelope.

## Roadmap order

1. SQLite store behind the same interface (multi-connection scale, still
   zero dependencies via `node:sqlite` where available).
2. Signed webhook triggers per provider (verify signature, then audit +
   policy before any agent wake-up).
3. OpenAPI import: generate catalog entries from provider OpenAPI documents
   instead of hand-writing paths — reuse, don't transcribe.
4. Publish the Dirgha/Lokahi/Abundance MCP servers (`io.github.Dirgha-AI/*`
   drafts already exist in `dirgha-skills/mcp/`) using this gateway as the
   credential and policy seam.
