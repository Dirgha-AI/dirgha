# Dirgha product research set

**Status:** research + positioning working set, 21 Dec 2026 (wave S2). Grounded in this
repository at the commit that adds it; every number is dated, measured, or marked
target/unmeasured. No competitor names. Naming follows the 2026-12-19 owner decision:
**Dirgha** is the single product name and every other product is a module
(`Dirgha Guard (Lokahi)`, `Dirgha Scan (Arniko)`, `Dirgha Witness (Hetu)`,
`Dirgha Pay (Abundance)`, `Dirgha Mail (Machine Mail)`, `Dirgha Computer Use (Savvy)`,
`Dirgha Health (Sancho)`, `Dirgha Science/Lab`).

| Doc | Answers |
|---|---|
| [`01-WHAT-DIRGHA-IS-NOW.md`](01-WHAT-DIRGHA-IS-NOW.md) | What is Dirgha today: planes, surfaces, modules, progressive-governance profiles, how a user starts, measured state, honest limits, 2.3/2.4 direction |
| [`02-USE-CASES-AND-PERFORMANCE.md`](02-USE-CASES-AND-PERFORMANCE.md) | The problem, personas, concrete use cases with expected examples and "how we perform today", computer use / voice-first / zero-human workflows, performance scorecard, what we have not measured yet |
| [`03-BENCHMARKS-EVALS-AND-ENGINEERING.md`](03-BENCHMARKS-EVALS-AND-ENGINEERING.md) | Benchmark and eval architecture: what exists (`src/eval/`, eval CI gate, desktop benchmarks, memory harness, design conformance), taxonomy of metrics, 2.3/2.4 target scorecard, engineering practices vs gaps, quantify-this-next backlog |
| [`04-MODULES-INTEGRATION-AND-OPTIONALITY.md`](04-MODULES-INTEGRATION-AND-OPTIONALITY.md) | How Guard/Scan/Savvy/Pay/Lab/Avatars integrate, what is optional vs always-on, what is in the hot path, performance impact (measured vs unmeasured), optionality risks |
| [`05-USE-CASE-PITCH-AND-AGENT-GUIDE.md`](05-USE-CASE-PITCH-AND-AGENT-GUIDE.md) | Use-case pitch and routing guide: one-liners, problem/why-now, when humans and agents should use Dirgha (and when not yet), hero use cases with proof, demo script, deck outline, planning business ladder, FAQ, moat/risks |
| [`06-FIRST-PRINCIPLES-ARCHITECTURE-AND-TARGETS.md`](06-FIRST-PRINCIPLES-ARCHITECTURE-AND-TARGETS.md) | First-principles invariants, target layered architecture and module contract, P0/P1/P2 findings, 2.3/2.4 measurable targets, enterprise-pilot readiness gate, continuous-shipping rules and next waves |

## Related canonical docs

- Architecture and taxonomy: `docs/architecture/STACK-TAXONOMY.md`, `docs/architecture/DIAGRAMS.md`, `docs/ARCHITECTURE.md`, `docs/MODULES.md`
- Experience atlas: `docs/experience/SCREENS-AND-FLOWS.md`, `docs/experience/INDUSTRY-STANDARDS.md`
- Evidence and limits: `docs/KNOWN-LIMITS.md`, `docs/validation/RISKY_FLOWS.md`, `desktop/evidence/perf/README.md`, `desktop/evidence/benchmarks/`
- Owner decisions (2026-12-19): singular vision / one product with modules, story & pitch pack — external decision docs referenced by the source briefs, not stored in this repo.

## Rules for editing this set

1. Every number carries a date and either a repo path or an explicit "internal dated
   measurement (external evidence)" label. Targets say **target**.
2. No competitor names; categories only.
3. Naming: `Dirgha <Module>` first, repo alias in parentheses for one transition cycle.
4. Pre-audit, pre-revenue and unverified items stay marked as such — no compliance,
   customer, or benchmark claims without a command or artifact behind them.
