# Maintainer handbook

<!-- evidence: src/receipts/__tests__/receipt.test.ts src/safety/__tests__/policy.test.ts -->

This is the working manual for someone who has to keep Dirgha healthy without
having written it. It maps the system, explains how the deterministic gate and
receipts fit together, indexes the architecture decision records (ADRs), and
points to the runbooks for the two things a new maintainer is asked to do
first: **cut a release** and **rotate a key**.

If you only have ten minutes, read §1 and §2, then open the runbook you need.

## 1. The system on one page

Dirgha is a local-first execution harness: one governed action path — provider
call, tool call, policy verdict, approval, receipt — shared by the CLI, the
desktop app, the web console, the control plane and the lab SDK. The full map
is in [ARCHITECTURE.md](ARCHITECTURE.md); the short version:

| Area | Where | What to know |
| --- | --- | --- |
| CLI / TUI | `bin/dirgha.mjs` → `src/cli/main.ts` | Verbs are listed in `src/cli/help-text.ts`; `docs/CLI-REFERENCE.md` is generated from that file by `scripts/render-cli-reference.mjs --write`, never edited by hand |
| Agent kernel | `src/kernel/` | Loop, messages, event stream |
| Tools | `src/tools/` | Built-in tool registry (`index.ts`) |
| Providers | `src/providers/` | OpenAI-compatible providers via `define-openai-compat.ts` |
| Policy gate | `src/safety/policy.ts`, `crates/lokahi-gate` | Fail-closed WASM gate; never let a missing/errored/unknown verdict allow an action |
| Receipts | `src/receipts/` | Canonical `dirgha.receipt/v1`, Ed25519-signed, offline-verifiable; kinds registry in `src/receipts/kinds.ts` |
| Local store | `src/state/db.ts` | Single-writer SQLite at `~/.dirgha/dirgha.db` |
| Work items | `src/work/` | Local-first tracker under `.dirgha/work/`; see `docs/work-items.md` |
| Control plane | `packages/control-plane/` | Accounts, workspaces, approvals, signed policy manifests |
| Desktop | `desktop/src`, `app_server/` | Tauri app and its JSON-RPC sidecar |
| Releases and CI | `.github/workflows/`, `scripts/`, `docs/RELEASES.md` | `ci-fast` is the blocking PR gate; `publish.yml` publishes on `v*` tags |

The repository rules for code changes are in [AGENTS.md](../AGENTS.md) and
[CONTRIBUTING.md](../CONTRIBUTING.md). Read them before your first commit.

## 2. How the gate and receipts fit together

Every consequential action passes through one path, and each step leaves
evidence:

```
model proposes a tool call
        │
        ▼
safety/policy.ts  ──►  WASM gate (crates/lokahi-gate) + host rules + shipped rules
        │                    ALLOW   ─────────► execute the tool
        │                    CLAMPED ─────────► execute the reduced action
        │                    FORBIDDEN ───────► refuse with a reason
        │                    (unknown, missing gate, or unmeasurable input → refuse)
        ▼
the decision is logged (Guard decision log, hash-chained) and, where the
module emits one, bound into a signed dirgha.receipt/v1
```

- **The gate is fail-closed.** If the gate is missing, errors, or returns a
  verdict it does not recognise, the action is refused. Any change to
  `src/safety/policy.ts` or `crates/lokahi-gate` must keep that property and
  add a test for each new case ([SAFETY rules in AGENTS.md](../AGENTS.md)).
  The rule model and CLI are documented in [GUARD.md](GUARD.md).
- **Receipts are the audit trail.** `dirgha.receipt/v1` is one canonical
  envelope: `kind`, `key_id`, `payload`, `payload_sha256`, `issued_at`,
  `nonce`, Ed25519 `signature`. Every module emits its own *kind* and registers
  it in `src/receipts/kinds.ts`, which binds a kind to the payload marker it
  must carry — a signed payload with the wrong shape fails closed with
  `kind_payload_mismatch`.
- **Receipts verify offline.** `dirgha receipt verify --in <file>` checks a
  receipt, a hash-chained ledger, or a bundle against a pinned key. The local
  evidence ledger is exported and verified with `dirgha evidence export` and
  `dirgha evidence verify`. In CI, every test that emits a receipt records it
  and `scripts/verify-test-receipts.mjs` re-verifies schema, signature and
  chain.
- **Signing keys are local by default.** Module CLI commands sign with the
  workspace audit key (`getOrCreateAuditKeyPair`, stored under the workspace
  `data/keys/`, public key and trust anchor under `~/.dirgha/audit-trust/`).
  The control plane's per-workspace keys and the master key are described in
  the [key custody runbook](security/KEY-CUSTODY.md).
- **Merge gates are receipts too.** A PR merge decision carries a
  `pr.merge.decision` receipt bound to the exact head SHA; an approving review
  must come from someone other than the maker. See `docs/DEVELOPER-WORKFLOW.md`
  once the developer-workflow change lands, and `src/pr/receipt.ts` today.

## 3. Architecture decision records

ADRs live in [`docs/adr/`](adr/). Read the 30-second version first, then the
record.

| ADR | Decision | Read it when |
| --- | --- | --- |
| [0001: protocol contract](adr/0001-protocol-contract.md) | One protocol contract for surfaces | You change an RPC/HTTP shape |
| [0001: single-writer SQLite](adr/0001-single-writer-sqlite.md) | One active control-plane writer on SQLite; no HA claim | You are tempted to add replicas |
| [0002: approval state machines](adr/0002-approval-state-machines.md) | Approvals are explicit state machines | You touch approvals or spend |
| [0003: billing mock isolation](adr/0003-billing-mock-isolation.md) | Billing mocks never mix with live paths | You touch billing or payments |
| [0004: fail-closed WASM policy gate](adr/0004-fail-closed-wasm-policy-gate.md) | The gate allows only on a measured, known verdict | You change policy evaluation |
| [0005: signed, offline-verifiable receipts](adr/0005-signed-offline-verifiable-receipts.md) | Every consequential action leaves a signed receipt | You add a new module, action or receipt kind |
| [0006: local-first work items](adr/0006-local-first-work-items.md) | Work items are local JSON with seven states; trackers are optional connectors and decisions leave signed receipts | You add a tracker connector or a state |
| [0007: SQLite → PostgreSQL migration](adr/0007-sqlite-to-postgres-migration.md) | SQLite stays the default store; the migration is one-way, verified and receipted | You touch the store or the migration tool |

Write a new ADR when a choice constrains future maintainers: copy the
structure of an existing record (Context, Decision, Consequences, Status) and
number it next in `docs/adr/`.

## 4. Runbooks

| Runbook | Use it for |
| --- | --- |
| [Cut a release](runbooks/cut-a-release.md) | Version bump, changelog, gates, tag, publish, verify |
| [Rotate a key](runbooks/rotate-a-key.md) | Provider keys, the workspace audit key, control-plane workspace and master keys |
| [On call](runbooks/on-call.md) | Triage, what to do first, when to escalate, what to write down |

Related references: [RELEASES.md](RELEASES.md) (release train rules),
[CI-TRIAGE.md](CI-TRIAGE.md) (reading a failed CI log),
[ONCALL-MONITOR.md](ONCALL-MONITOR.md) (the `dirgha monitor` loop),
[security/KEY-CUSTODY.md](security/KEY-CUSTODY.md) (control-plane key custody
and revocation), [GA-CHECKLIST.md](GA-CHECKLIST.md).

## 5. Your first week

1. Read this page, [ARCHITECTURE.md](ARCHITECTURE.md) and
   [AGENTS.md](../AGENTS.md).
2. Build and run the offline suite once:
   `npm ci`, `npm run build`, `npm test`.
3. Cut a release in a dry run: `dirgha release plan --repo .` (it never tags,
   pushes or publishes) and read the plan against
   [cut-a-release.md](runbooks/cut-a-release.md).
4. Walk the [rotate-a-key runbook](runbooks/rotate-a-key.md) against a scratch
   workspace: mint an audit key, sign a receipt, verify it offline, then rotate
   the key and confirm the old receipt still verifies with the old public key.
5. Read the [on-call runbook](runbooks/on-call.md) before your first shift.

## 6. Ground rules

- Never report a result you did not compute; tools that do not call a real
  service must say so (`"simulated": true` and a `Demo:` description).
- Never commit secrets. Tests may create keys under git-ignored folders only.
- No new network calls in tests; the offline suite runs without the network.
- Keep the gate fail-closed and keep receipts verifiable offline.
- Every change to a user-facing surface gets tests, an independent review by
  someone other than the author, and a pull request title that names the
  user-visible change. Changelog entries are generated from those titles at
  release time, never written inside the pull request.
