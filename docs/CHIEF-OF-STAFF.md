# Engineering Chief of Staff Digest

`dirgha digest` (alias `dirgha chief-of-staff`) builds a deterministic
periodic summary of open PRs, agent/runner runs, approvals, Avatar budgets and
open questions. It is designed for offline verification first: the same
structured input always produces the same JSON and text digest.

## What it reports

| Section | Source shape | Exact counts |
| --- | --- | --- |
| Pull requests | `pullRequests` items (open state only in output) | open, draft, failing checks, changes requested, blocked |
| Agent runs | `agentRuns` items | total, running, queued, succeeded, failed, blocked, waiting approval, cancelled, active |
| Approvals | pending and decided items | pending, approved, denied, expired, decided |
| Usage / budget | per-Avatar budget and spend in cents | budgeted Avatars, total budget, total spend, remaining, over-budget Avatars |
| Questions | open/answered/closed items | open, answered, closed, blocking, needs decision |

Derived lists are deterministic:

- **Blockers**: blocked/failing/changes-requested open PRs, failed/blocked runs,
  over-budget Avatars, and blocking open questions.
- **Decisions needed**: pending approvals (ordered by expiry), runs waiting for
  approval, and open questions marked `needsDecision`.
- **Deltas**: differences from a previous digest snapshot for open PRs, active
  runs, pending approvals, budget spend and open questions.

Ordering is stable: pull requests by `updatedAt` descending then `id`, runs by
`updatedAt` descending then `id`, pending approvals by expiry then request time
then `id`, decided approvals by decision time descending then `id`, usage by
`avatarId`, questions by blocking/decision priority then `updatedAt` descending
then `id`, blockers by source then `id`, and decisions by due time then source
then `id`.

## Honesty rules

- Every section is either `ok` with exact counts/items or `unavailable` with a
  reason and `null` counts/items.
- A missing adapter, an explicit unavailable source, or an adapter exception is
  reported as `unavailable`; it never becomes zero.
- An empty source is `ok` with zero counts and an explicit empty-state line.
- Aggregate counts that depend on unavailable sources are `null` (for example
  `blockers` and `decisionsNeeded`), while known entries remain listed as
  incomplete.
- IDs and links come only from source records; nothing is synthesized.

## CLI

```bash
dirgha digest --fixture                 # built-in engineering fixture (text)
dirgha digest --fixture --json          # stable JSON document
dirgha digest --fixture empty           # explicit empty state
dirgha digest --file ./sources.json     # offline structured source bundle
dirgha digest --file ./sources.json --since 2026-12-18T12:00:00.000Z
dirgha digest --file ./sources.json --previous ./last-digest.json
```

`--since` filters activity lists (PR updates, run updates, pending approval
request times, decided approval times and question updates) to the window while
leaving the budget snapshot current. `--previous` accepts a prior digest JSON
and fills the delta baseline. Without `--fixture` or `--file`, every source is
reported `unavailable` with the reason "no source adapter configured; use
--fixture or --file".

### Fixture bundle format

A fixture file is JSON with optional `generatedAt`, optional `baseline`, and a
`sources` object. Each source is either:

```json
{ "status": "ok", "data": [] }
```

or:

```json
{ "status": "unavailable", "reason": "control-plane unreachable" }
```

<!-- evidence: src/chief-of-staff/__tests__/chief-of-staff.test.ts -->
Supported source keys are `pullRequests`, `agentRuns`, `approvals`, `usage`
and `questions`. Unknown keys and malformed fields are rejected rather than
silently ignored.

## Opt-in schedule

<!-- evidence: src/chief-of-staff/__tests__/chief-of-staff.test.ts -->
The schedule is **off by default**. Two explicit opt-ins are supported:

- Stored config at `~/.dirgha/chief-of-staff/schedule.json` managed by
  `dirgha digest schedule enable --interval <minutes>` / `disable` / `status`.
- Environment flag `DIRGHA_DIGEST_SCHEDULE_ENABLED=1` (optionally with
  `DIRGHA_DIGEST_INTERVAL_MINUTES`). Intervals are whole minutes in `[5, 10080]`.

Library callers can use `resolveDigestSchedule`, `nextDigestRunAt` and
`createDigestScheduleHook`. The hook is pure: `tick()` returns
`{ ran: false, reason: "disabled" }` without calling `run()` while disabled,
and `{ ran: false, reason: "not_due" }` until the interval elapses.

## Library surface

`src/chief-of-staff/` exports:

- `buildDigest(adapters, options)` — adapter interface for live sources
  (`pullRequests`, `agentRuns`, `approvals`, `usage`, `questions`).
- `buildDigestFromBundle(bundle, options)` — offline bundle/fixture builder.
- `formatDigestText(digest)` — deterministic text renderer.
- `parseDigestBundle`, `baselineFromDigest` — strict JSON input parsing.
- `ENGINEERING_FIXTURE`, `EMPTY_FIXTURE`, `unavailableBundle` — offline
  fixtures.
- Schedule helpers and types described above.

Wiring live control-plane repositories/routes into adapters is a separate
integration step; this slice ships the deterministic builder, fixtures, CLI
and opt-in schedule hook.

## Verification

```bash
npx vitest run --config vitest.offline.config.ts \
  src/chief-of-staff/__tests__/chief-of-staff.test.ts \
  src/cli/subcommands/__tests__/digest.test.ts
npx tsc --noEmit -p tsconfig.json
```
