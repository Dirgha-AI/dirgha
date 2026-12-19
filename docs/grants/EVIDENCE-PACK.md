# Evidence pack

**Status: draft for owner review; not submitted anywhere.** Companion to
[`ONE-PAGER.md`](ONE-PAGER.md).

How to read this index: each row is a **pointer to something reproducible**,
not a claim that a reviewer has to trust. Counts are deliberately not quoted;
run the command on the tagged commit and read the number yourself. Lines with
a number that could read as a claim carry one of these markers:

- `OWNER` marker (bracketed) — only the owner can supply the fact.
- `[VERIFY: ...]` — copied from research or memory; check the source before use.
- `[src: ...]` — where a number came from.

## Index

| Area | Evidence | Where | What it supports |
|---|---|---|---|
| Offline proof | `dirgha demo` (no network, no key) | [`docs/demo.md`](../demo.md), `src/demo/offline-demo.mjs`, `demo/` | The shipped gate refuses a destructive action; the allowed tool call really runs; the receipt verifies offline against a pinned key; tampering fails by name |
| Pilot acceptance | `dirgha demo --offline`, `dirgha demo --check` | [`docs/pilot-acceptance.md`](../pilot-acceptance.md), [`docs/pilot-operations.md`](../pilot-operations.md), `demo/pilot-pack/` | Agreed pass/fail checklist; customer-kept evidence bundle that stays verifiable if the vendor relationship ends |
| Receipt conformance | `npm run test:conformance` | `packages/receipt-conformance/check.mjs` | Our receipt format is exercised against an external conformance harness and its published vectors, not only our own tests |
| Policy gate | Fail-closed policy loading | `src/safety/policy.ts`, `src/safety/` (decision, approval bus, audit log, conformance), `crates/lokahi-gate/`, `extensions/firefox-mv3/lokahi_gate.wasm`, `demo/policy.json` | Deny/refuse wins; a missing or unknown gate response refuses; the demo pins the gate module hash it graded |
| Evidence layer | Canonical receipts, checkpoints, ledger, vectors | `src/evidence/`, `src/evidence/__tests__/decision-receipt.test.ts`, `packages/receipt-conformance/` | One receipt format with canonical JSON, hash chain, checkpoints and an external conformance harness |
| Durable runs | Runner architecture, task store and migrations | [`docs/architecture/DURABLE-RUNS.md`](../architecture/DURABLE-RUNS.md), `src/state/`, `src/cli/subcommands/__tests__/avatar.test.ts` | Durable waits, checkpoints and resumable runs |
| Avatars / relays | Governed teammates, teams, relays | [`docs/architecture/AVATARS.md`](../architecture/AVATARS.md), [`docs/architecture/AVATARS-RELAYS.md`](../architecture/AVATARS-RELAYS.md) | Roles, memory, teams, budgets, approval-gated tools |
| Trust levels | Module trust model | [`docs/architecture/004-trust-levels.md`](../architecture/004-trust-levels.md) | How the kernel treats each module's execution |
| Security posture | Threat surface and data flow | [`docs/security/OVERVIEW.md`](../security/OVERVIEW.md), [`docs/security/QUESTIONNAIRE.md`](../security/QUESTIONNAIRE.md), [`docs/security/DATA-FLOW.md`](../security/DATA-FLOW.md), [`SECURITY.md`](../../SECURITY.md) | What is enforced, what is delegated, where data goes |
| Compliance gap | Honest status | [`docs/security/SOC2-GAP.md`](../security/SOC2-GAP.md) | The gap between today and an enterprise attestation |
| Privacy / residency | Data residency | [`docs/privacy/DATA-RESIDENCY.md`](../privacy/DATA-RESIDENCY.md) | Where user data lives and how to self-host |
| Supply chain | SBOM, licences, pack hygiene | [`docs/SUPPLY-CHAIN.md`](../SUPPLY-CHAIN.md), `THIRD_PARTY_NOTICES.md`, `NOTICE`, `npm run test:pack-hygiene` | Permissive-only borrowing with provenance; no secrets or local artifacts in the package |
| Release train | Compatibility manifest and release notes | [`docs/compatibility/`](../compatibility/), [`docs/release/`](../release/) | Versioned releases with recorded integration notes |
| Operations | SLO and operations docs | [`docs/operations/SLO.md`](../operations/SLO.md) | What reliability commitments exist and at what stage |
| Governance | Open process | `GOVERNANCE.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CODEOWNERS` | How decisions, contributions and reviews happen |
| Lab suite | Protocol compile / simulate / verify | [`docs/lab/`](../lab/), `packages/lab-*`, `npm run test:lab` | A vertical where the same evidence discipline is applied |
| Orchestration | Static work scheduler | `scripts/orch-schedule.mjs`, `node --test scripts/orch-schedule.test.mjs` | Bounded parallel work with deterministic scheduling |
| Grants pack itself | Pack checker | `node --test scripts/grants-check.test.mjs` | These documents are machine-checked for placeholders, unsourced numbers and submission status |

## Reproduction commands

Run from the repository root on the tagged commit:

```bash
npm test                      # offline unit + gateway + launcher floor
npm run test:conformance      # external receipt conformance harness
npm run test:pack             # packs and installs the tarball, runs the bin
npm run test:pack-hygiene     # no secrets/local artifacts in the package
node --test scripts/grants-check.test.mjs
node bin/dirgha.mjs demo      # offline proof, no key/network
```

Heavy suites (full lab, Rust workspace, e2e) are listed in
[`AGENTS.md`](../../AGENTS.md) and are the release-train gate, not a quick
check.

## Cross-repo and module evidence (not in this repository)

The Dirgha family includes modules whose code lives in other repositories
(mail, payments, policy, witness, security scanning, computer use, health,
science). This pack indexes **only** what is in this repository. Evidence for a
module submission must come from that module's own public repository and its
own test log; nothing here should be read as proof for another repo.
`[OWNER: confirm the public repo and evidence log for each submitted module]`

## What we cannot claim yet

| Claim | Why not yet | What would change it |
|---|---|---|
| Independent security audit | No external audit has been completed | An audit report and a fix log, published |
| SOC 2 / ISO / HIPAA / medical certification | No attestation exists | A completed audit / certification body decision |
| Customers, design partners, revenue | None are claimed | Signed agreements the owner can name |
| Adoption metrics (users, downloads, stars) | Not measured or not claimed here | Public, dated measurements |
| Benchmark superiority | We publish no comparative benchmark claim | A reproducible benchmark with published inputs |
| Mail module is "secure", "audited", "MLS", or "production" | The module is pre-audit and several wire-format and group-messaging gaps are open | Conformance and interop tests plus an external audit |
| Mainnet payment safety | Test/dry-run paths are the default | Audited rails and a funds policy |
| Hardware attestation on all platforms | Only one platform backend is live; others are modelled | Platform probes and negative tests per platform |
| Full desktop RPC surface | Part of the contract is delegated to a pinned upstream runtime | Per-method disposition evidence |
| A certified SCITT profile | Only a DSSE envelope slice is exported | A certified profile implementation |
| Cross-module unification complete | One identity / receipt / approval / spend implementation is the in-progress convergence work | The convergence sprints' acceptance gates |
| Team size, advisors, legal entity | Not stated in this repository | `[OWNER: supply and confirm]` |

If a claim is not in the index above with a reproducible pointer, treat it as
not made.
