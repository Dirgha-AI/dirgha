# Dry-run and soak

<!-- evidence: src/fleet/__tests__/apply-back-dry-run.test.ts src/fleet/__tests__/runner-dry-run.test.ts src/integrations/__tests__/deploy-client-dry-run.test.ts -->

Global switch for risky flows, the inventory that proves coverage, and the
bounded soak that runs nightly.

## The switch

| Variable | Meaning |
|---|---|
| `DRY_RUN=1` | Every guarded flow plans instead of dispatching. |
| `DIRGHA_DRY_RUN=1` | Alias for callers that namespace their env. |
| `DRY_RUN_OVERRIDE=1` (or `all`) | Operator override: allow real dispatch of every kind. |
| `DRY_RUN_OVERRIDE=deploy,spend` | Operator override for named kinds only. |

The override is deliberately two-key. A real dispatch happens only when the
call site also asks for it (`dryRun: false` / `override: true`) **and** the
operator allowed that kind. Env alone or call site alone still refuses, so a
caller bug cannot silently turn a plan into a spend, send or deploy.

The guard lives at the adapter boundary (`assertRealDispatchAllowed` in
`src/safety/dry-run.ts`), not only at the command entry point.

## Covered flows

Each dry-run prints a plan, performs zero side effects, and is tested by
spying on the transport/fs/exec boundary and asserting zero calls.

| Flow | Entry point | Dry-run | Test |
|---|---|---|---|
| Spend / GPU | `gpu_compute` `provision` / `stop` | `dryRun: true` (default under `DRY_RUN`) | `src/tools/__tests__/gpu-compute-dry-run.test.ts` |
| Mail send | `dirgha agent send ... --dry-run`; `Mailbox.send` | CLI flag, `planMailboxSend`, `Mailbox.planSend` | `src/state/__tests__/mailbox-dry-run.test.ts` |
| Deploy | `createDeployClient({ dryRun: true })` | mutating project/deployment/upload calls return a `DeployPlan` | `src/integrations/__tests__/deploy-client-dry-run.test.ts` |
| Fleet dispatch | `runFleet({ dryRun: true })` | plan only: no worktree, model call, ledger or event | `src/fleet/__tests__/runner-dry-run.test.ts` |
| Git apply-back | `applyBack(worktree, { dryRun: true })` | plan only: no commit, diff, patch file or apply | `src/fleet/__tests__/apply-back-dry-run.test.ts` |

Existing dry-runs kept in the inventory: `dirgha stack up --dry-run`,
`dirgha register --dry-run`, and the computer-use dry-run adapter.

## Inventory

`docs/validation/RISKY_FLOWS.md` and `docs/validation/risky-flows.json` are
generated from `src/safety/risky-flows.json`:

```sh
node scripts/risky-flow-inventory.mjs          # regenerate
node scripts/risky-flow-inventory.mjs --check  # gate (also runs in vitest)
```

The generator flags every file under the registered roots that can mutate,
spend, send, deploy, dispatch, commit or reach the network. Each flow resolves
to a dry-run, an exemption or a documented root default. A file matching a
critical indicator (spend/send/deploy/git-write/dispatch) cannot fall back to a
default: it needs an exact entry or an exemption with a reason.

Accepted risk is a written decision, not silence: see the table in
`RISKY_FLOWS.md` for each reason and revisit it when the flow grows.

## Soak

```sh
npm run soak
```

Runs `src/safety/__tests__/soak.test.ts`: 20 bounded cycles of a
representative dry-run pipeline (mail plan → fleet dispatch plan → git
apply-back plan → temp file write/read/delete → state rewrite). The harness
(`src/safety/soak.ts`) fails on a non-identical cycle digest, leftover temp
files, handle growth, heap growth over budget, or a growing state file.

The nightly job runs `npm run soak` plus the targeted suite; three consecutive
green nights are the gate for declaring the soak healthy.
