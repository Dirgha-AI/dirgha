# `packages/integrations/` — governed integration gateway

## Purpose

A self-hosted gateway that gives Dirgha agents access to third-party apps
(Gmail, GitHub, Slack, Notion, Stripe, …) without credentials ever entering
the model's context, and without hosting those credentials in a third-party
cloud. Declarative catalog over official REST APIs, encrypted credential
vault, fail-closed policy gate, hash-chained audit receipts. Zero npm
dependencies: Node standard library only.

This package is the standalone, fully tested core. The `dirgha integrations`
CLI verb (`src/cli/subcommands/integrations.ts`) wires it into Dirgha and
injects the repo's SSRF-safe `safeFetch` as the executor's fetch
implementation — the package's `fetchImpl` seam exists for exactly this.

## Invariants

- **The model is untrusted.** Credentials are injected server-side at
  execution time and never returned to the caller. Responses that echo a
  credential are redacted before return.
- **Fail closed.** Unknown provider/tool/connection is a denial. Writes
  (`access: "write"`) require a recorded approval; spend requires approval
  plus an amount inside the connection's mandate caps — single-amount,
  rolling daily/monthly windows derived from the audit log (T-317), and
  a signed distinct-approver record at/above `fourEyesThreshold` (T-318).
  Executed spend (upstream succeeded) also appends a settlement evidence
  entry to the chain (T-319); failed upstream calls never settle.
- **Approval is never self-service over MCP.** When
  `DIRGHA_INTEGRATIONS_APPROVAL_TOKEN` is set, the MCP layer downgrades
  model-supplied `approved: true` unless the out-of-band human token matches.
- **Crypto is the platform's.** AES-256-GCM via `node:crypto`; keys are
  operator-supplied (32 bytes). No hand-rolled cryptography.
- **No third-party runtime dependency.** No SaaS catalog, no hosted auth.
  Aggregator catalogs (Composio/Nango/Pipedream) are discovery intelligence
  only — see `docs/DISCOVERY.md`. Read each upstream LICENSE before reusing
  any code from it.
- **Every decision is receipted.** Allow and deny both append to the
  hash-chained audit log; `audit verify` must stay green.

## Tests

```bash
npm test --prefix packages/integrations
```

Fixture-driven connector/event suites plus vault binding/tamper, catalog
validation/search, policy classes, cumulative mandate windows + four-eyes
approval + settlement evidence + SEC-GAP-1 regressions, execution against a
mock upstream, encrypted-at-rest storage, OAuth exchange + refresh, HTTP auth
gates, MCP surface and approval gate, CLI.
New behaviour needs a test that fails before it.

## Never

- Never return a credential (or a slice of one) from any API, MCP tool, or CLI output.
- Never add a provider tool without an access class; default is deny.
- Never weaken the policy gate to make a demonstration pass.
- Never follow a redirect with credentials attached — under Dirgha wiring the
  executor fetch is `safeFetch`, which returns 3xx instead of following.
- Never commit a real token, key, or data-store file (`data/` is ignored).

## Owner

Integrations lane. Changes to the policy semantics in `src/policy.mjs`
(read/write/spend classes, mandate caps) also need safety review, because
they change what an agent may do without asking.

## Known seams / roadmap

- Single-node JSON store; the store interface is the swap point for SQLite.
- Standalone entrypoints (`src/server.mjs`, `src/mcp.mjs`, `src/cli.mjs`)
  use global `fetch` when run outside Dirgha. Under `dirgha integrations`
  the verb injects `safeFetch`. Unify on the injected fetch for the
  standalone paths before calling them hardened.
- Connector webhook signature verification + event normalization live in
  `src/events.mjs` (wired to control-plane Avatar routines via
  `docs/CONNECTORS.md`); background syncs and OpenAPI-imported catalog entries
  remain roadmap items in `docs/DESIGN.md`.
