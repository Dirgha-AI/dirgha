# Computer-use planner spike

<!-- evidence: src/cli/subcommands/__tests__/computer.test.ts -->

## Status and boundary

This is a standalone, inert spike. It does not register a tool, change default
runtime behavior, capture a screen, inject input, invoke an OS automation
library, or make a network request. The only execution implementation is
`DryRunAdapter`, which records steps and returns `simulated: true`.

The existing Lokahi runtime in `src/safety/lokahi-runtime.ts` evaluates a
registered `ToolCall`. Reusing it for this spike would require a live
`computer_use` tool registration, which this lane forbids. The spike therefore
keeps its policy evaluator local and reuses only the dependency-free RFC 8785
canonical JSON and SHA-256 helpers in `src/evidence/canonical.ts`.

## Architecture

```
explicit PlannerGoal + injected ObserverSnapshot
                    |
                    v
             planComputerUse()
                    |
          validated, immutable Plan
          with canonical SHA-256 digest
                    |
                    v
       executePlan(plan, adapter, token)
                    |
       policy evaluated before every step
          |                         |
       deny                         allow
          |                         |
       stop                 adapter.execute(step, token)
                                      |
                                      v
                           DryRunAdapter (only impl)
                                      |
                              simulated result + record
```

### Contracts

- `Action` is a discriminated union: `observe`, `move`, `click`, `type`, `key`,
  and `scroll`.
- `Step` carries the action, observed target and target digest, rationale, risk
  level, and `requiresApproval`.
- `Plan` carries the explicit goal, observer snapshot digest, ordered steps, and
  a digest over the canonical plan excluding the digest field itself.
- `ObserverSnapshot` and every target digest are injected. The planner never
  observes the computer itself.
- `PlannerGoal` is structured and explicit. Free-form natural language is not
  parsed or guessed.

### Deterministic planning

Target resolution is exact and case-sensitive across target ID, label, and
aliases. Zero matches throw `UNKNOWN_TARGET`; multiple matches throw
`AMBIGUOUS_TARGET`. No plan or approvable digest is produced in either case.

Every non-observe plan begins with an `observe` step. The requested action is
appended with deterministic step IDs, rationale, risk, and
`requiresApproval: true`. An observe-only goal produces one observe step.

### Policy

`createComputerUsePolicy()` is default-deny for every non-observe step. A
non-observe step is allowed only when all of the following hold:

1. The complete plan validates and its recomputed digest matches.
2. The supplied step is exactly the plan step being evaluated.
3. `DIRGHA_COMPUTER_USE=1` exactly.
4. The kill switch is not engaged.
5. An approval token is present.
6. The token's `planDigest` equals the validated plan digest.
7. The token's `expiresAt` is a valid timezone-aware ISO-8601 timestamp strictly
   in the future, and the policy clock is finite.

The kill switch is engaged by `DIRGHA_COMPUTER_USE_KILL_SWITCH=1` or by an
injected host callback. A throwing kill-switch check denies. Observe is
non-actuating and is allowed without the actuation opt-in or approval token.

`executePlan()` evaluates policy immediately before each adapter call and stops
at the first denial, abort, adapter error, or failed result. A denied step is
never passed to an adapter.

## Safety invariants

- No real adapter exists in this lane.
- No computer-use tool is registered and no default behavior changes.
- Unknown or ambiguous targets fail closed.
- Non-observe steps always require approval; validation rejects a forged plan
  that clears the flag.
- Approval is bound to the exact canonical plan digest and expires.
- The kill switch is checked on every non-observe evaluation, not cached.
- Plan and step digests use RFC 8785 canonical JSON plus SHA-256.
- Dry-run results always set `simulated: true`.
- Execution stops on the first policy denial or adapter failure.

## What is proven

- Deterministic planning from an injected snapshot for all six action kinds.
- Exact target resolution with closed failure for unknown and ambiguous targets.
- Digest tamper detection and approval-flag invariant enforcement.
- Default denial, exact environment opt-in, stale approval refusal, digest
  mismatch refusal, and kill-switch refusal.
- Per-step kill-switch evaluation.
- Ordered dry-run execution with simulated results and recorded steps.
- Denied non-observe steps do not reach the adapter.

## What is not proven

- Screen observation, accessibility-tree quality, target stability, or visual
  grounding.
- Real pointer, keyboard, window, browser, or OS behavior.
- Multi-step replanning after the screen changes.
- Approval UX, authenticated approver identity, quorum, or replay storage.
- Integration with the live tool registry, approval bus, audit ledger, or
  signed decision receipts.
- Sandboxing, rate limits, focus handling, destructive-action classification, or
  emergency-stop latency under a real adapter.
- Security of any future real adapter.

## Integration point for a future lane

A future implementation must register an explicitly approved computer-use tool
or verb and route it through the existing runtime gate before any adapter is
called. That integration should:

1. Obtain an observer snapshot through a separately reviewed, permissioned
   observation capability.
2. Build and display the exact plan digest for approval.
3. Use the existing digest-bound approval contract and evidence ledger.
4. Revalidate the plan and kill switch immediately before every non-observe
   step.
5. Refuse when the observed target digest changes or the target disappears.
6. Record allow/deny decisions and simulated-versus-real outcomes honestly.

Until that integration exists, importing this spike cannot actuate a computer.

## Real-adapter acceptance checklist

A real adapter must not be merged until all items below have evidence:

- [ ] Explicit product and security approval for a real adapter.
- [ ] Any OS automation dependency is explicit, pinned, reviewed, and absent by
      default.
- [ ] Adapter is selectable explicitly and remains absent by default.
- [ ] Live tool/verb registration passes the existing Lokahi and approval gates.
- [ ] Approval is authenticated, digest-bound, expiring, and replay-resistant.
- [ ] Every non-observe step rechecks `DIRGHA_COMPUTER_USE=1`, the kill switch,
      plan digest, step membership, and target digest.
- [ ] Target disappearance, duplicate targets, stale snapshots, and focus changes
      fail closed.
- [ ] Text and key payloads are bounded, redacted from logs where appropriate,
      and never included in approval tokens.
- [ ] Destructive shortcuts and submission controls receive explicit risk review.
- [ ] Execution stops immediately on denial, kill switch, abort, or adapter error.
- [ ] Audit records distinguish planned, approved, simulated, executed, failed,
      and indeterminate outcomes.
- [ ] Tests prove denied steps produce no input or screen side effects.
- [ ] Linux and Windows acceptance tests run in an isolated disposable session.
- [ ] A human can revoke access and verify that no input is injected afterward.
