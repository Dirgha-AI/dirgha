# Dirgha product overview (public set)

This directory holds the **public** product overview and the public architecture/experience
atlas. Strategy, pricing, internal benchmark baselines, risk findings and pilot-readiness
work live in the private workspace only — see `docs/PUBLIC-PRIVATE-POLICY.md`.

| Doc | Answers |
|---|---|
| [`01-WHAT-DIRGHA-IS-NOW.md`](01-WHAT-DIRGHA-IS-NOW.md) | What Dirgha is today: planes, surfaces, module statuses, governance profiles, how to start, in-repo measurements, honest limits, 2.3 direction |
| [`AGENT-GUIDE.md`](AGENT-GUIDE.md) | Agent-facing guide: when to use Dirgha (and when not yet), entry points, task routing table, honest limits pointer |
| [`../architecture/STACK-TAXONOMY.md`](../architecture/STACK-TAXONOMY.md) | Planes, surfaces, canonical objects, unified-experience rules |
| [`../architecture/DIAGRAMS.md`](../architecture/DIAGRAMS.md) | Mermaid diagram pack (context, planes, RPC seam, lifecycle, approvals, receipts, deployment) |
| [`../experience/SCREENS-AND-FLOWS.md`](../experience/SCREENS-AND-FLOWS.md) | Screen inventory per surface + 8 canonical flows × 6 surfaces matrix, with honest gaps |
| [`../experience/INDUSTRY-STANDARDS.md`](../experience/INDUSTRY-STANDARDS.md) | WCAG/Nielsen/agent-UX standards traceability, per-surface evidence audit, P0/P1/P2 gap table |
| [`../validation/desktop-gap-matrix.json`](../validation/desktop-gap-matrix.json) | Dated desktop gap-matrix artifact (34 rows) |
| [`../experience/PARITY-PROOF.md`](../experience/PARITY-PROOF.md) | Cross-surface approval and receipt parity smoke and how to run it |
| [`../experience/HIG-CHECKLIST.md`](../experience/HIG-CHECKLIST.md) | Platform-conventions (HIG) checklist: proven vs unchecked per convention |
| [`../validation/benchmarks/README.md`](../validation/benchmarks/README.md) | Safety and receipt micro-benchmarks (`scripts/bench-safety.mjs`) |
| [`../operations/BACKUP-RESTORE-DRILL.md`](../operations/BACKUP-RESTORE-DRILL.md) | Backup and restore drill runbook for the single-writer SQLite design |
| [`../PUBLIC-PRIVATE-POLICY.md`](../PUBLIC-PRIVATE-POLICY.md) | Public vs private documentation policy for this repository and the private workspace |

## Rules for editing this set

1. Every number carries a date and either a repo path or an explicit "internal dated
   measurement" label. Targets say **target**.
2. No competitor names; categories only.
3. Naming: `Dirgha <Module>` first, repo alias in parentheses for one transition cycle.
4. No pricing, fundraising, business model, internal status ratios or unfixed risk
   findings in this public directory.
5. Pre-audit, pre-revenue and unverified items stay marked as such — no compliance,
   customer, or benchmark claims without a command or artifact behind them.
