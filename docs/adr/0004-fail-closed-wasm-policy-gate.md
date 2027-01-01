# ADR 0004: Evaluate every action through a fail-closed WASM policy gate

- Status: accepted
- Date: 31 December 2026
- Scope: policy enforcement across the CLI, desktop, web console and control plane
- Related: [GUARD.md](../GUARD.md), `src/safety/policy.ts`, `crates/lokahi-gate`

## Context

Dirgha runs model-proposed tool calls (shell, file writes, network access,
spend) on a user's machine. A policy check that fails *open* is worse than no
check: a missing file, a crashing evaluator or an unrecognised verdict would
silently turn into permission.

The policy engine also has to be the same engine on every surface — CLI,
desktop, web console, control plane — and it has to be testable offline and in
a sandbox.

## Decision

1. **One gate, many callers.** Every module evaluates permissions through the
   single policy surface (`src/safety/guard/` backed by the WASM gate built
   from `crates/lokahi-gate`). Modules do not implement their own permission
   checks.
2. **Fail closed.** If the gate is missing, throws, times out, or returns a
   verdict that is not one of the known outcomes, the action is **refused**.
   An input that cannot be measured is refused, not assumed safe.
3. **Deterministic verdict with an explain trace.** A call gets exactly one of
   ALLOW, CLAMPED or FORBIDDEN with a hashed explain trace; equivalent calls
   produce identical traces. Unknown actions and unknown verdicts fail closed.
4. **Every decision is logged.** Decisions go to the append-only, hash-chained
   Guard decision log; the log head can be pinned with a signed receipt so a
   truncated prefix is detectable.
5. **Changes ship with their refusal tests.** Any change to
   `src/safety/policy.ts` or `crates/lokahi-gate` must keep the property above
   and add a test for each new case (see AGENTS.md, rule 1).

## Consequences

- A broken gate blocks work instead of allowing it — the failure mode is loud.
- Every surface shares one rule model, so a rule added once applies everywhere.
- The gate is fast enough to run inline because it is compiled to WASM and
  carries no network dependency.
- Contributors must write refusal cases for new inputs; "it works" is not
  enough evidence for a policy change.
