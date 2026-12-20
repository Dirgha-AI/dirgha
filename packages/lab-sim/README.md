# @dirgha/lab-sim

Deterministic, offline simulation of compiled Dirgha Lab protocols. This package never calls a network or hardware. A report always has `simulated: true`; it is not evidence that a physical action occurred.

## API

```ts
import {
  simulateCompiledProtocol,
  WorkcellSimulator,
  verifyEventTrace,
} from "@dirgha/lab-sim";

const report = simulateCompiledProtocol(protocol, workcell, {
  max_duration_s: 60,
  faults: [{ type: "timeout", action_id: "read-1", duration_s: 5 }],
});

if (!report.ok) console.error(report.errors);
```

`simulateCompiledProtocol(protocol, workcell, options?)` validates both inputs, executes actions sequentially, and returns a `SimulationReport`.

`WorkcellSimulator` supports incremental execution:

- `step()` starts the next pending action, or completes the active action.
- `observe()` returns a defensive snapshot of current state.
- `injectFault(fault)` adds a deterministic fault and rejects unknown targets.
- `reset()` restores the initial snapshot and configured faults, clearing manual injections.
- `run()` steps to completion and returns the final report.
- `report()` returns current progress without advancing time.

Actions transition `pending -> running -> succeeded|failed`. State tracks instrument health/activity, the active action, completed and failed IDs, and elapsed simulated seconds.

## Faults

Each fault targets exactly one action or instrument:

```ts
{ type: "timeout", action_id: "read-1", duration_s: 5 }
{ type: "unavailable", instrument_id: "reader-1" }
{ type: "parameter_out_of_range", action_id: "pipette-1" }
```

Action-specific faults take precedence over instrument faults. An instrument-level `unavailable` fault marks that instrument unavailable when encountered, so later actions on it also fail. Faults do not silently skip actions.

`max_duration_s` caps **simulated** elapsed time. An action that would exceed the cap fails after consuming the remaining time; pending actions are not started. Per-action `max_duration_s` determines nominal duration. Without either limit, an action consumes one simulated second.

## Validation

The simulator reuses `validateCompiledProtocol`, `validateWorkcell`, and `validateCapability` from the shared contracts. It additionally rejects:

- missing required/action instruments and duplicate instrument IDs;
- unhealthy (`degraded`, `unavailable`, `unknown`) instruments;
- unknown capabilities or action metadata that disagrees with the capability;
- duplicate action IDs and low-risk physical actions (shared validators);
- non-finite, cyclic, or non-JSON data that cannot be traced deterministically;
- malformed, ambiguous, or unknown fault targets;
- capability-declared parameter bounds (`minimum`, `maximum`, `enum`).

Structural or semantic validation errors produce `ok: false`, errors, and no action events. Validation is fail-closed, not a scientific or physical safety certification.

## Event integrity

Events contain sequence number, type, action/instrument IDs, status, simulated time, details, previous hash, and hash. `hash = SHA-256(canonicalJson(event without hash))`; `canonicalJson` recursively sorts object keys and preserves array order. The first event has `previous_hash: null`.

`verifyEventTrace(events)` checks sequence numbers, previous-hash links, hash shape, and recomputed content hashes. Reports and observations are defensive snapshots.

## Deterministic workcell twin

The package also exports a deterministic workcell twin (`runWorkcellTwin`,
`WorkcellTwin`, `replayWorkcellTwin`, `verifyWorkcellTwinTrace`,
`serializeTwinTrace`, `DeterministicClock`, `SeededRng`) that models plate maps,
well volumes, simulated timing, synthetic temperature evolution, injected
clock/RNG, a four-type fault matrix (`pipette_failure`, `temperature_drift`,
`missed_step`, `volume_short`) and replayable hash-chained traces. Reports
always carry `simulated: true`. The twin is a synthetic bookkeeping model, not a
physics-validated model; see `docs/lab/TWIN.md`.

```ts
import { replayWorkcellTwin, runWorkcellTwin, serializeTwinTrace } from "@dirgha/lab-sim";

const trace = runWorkcellTwin(protocol, workcell, {
  plates: [{ plate_id: "plate-1", rows: 2, columns: 3 }],
  sample_wells: { "sample-a": { plate_id: "plate-1", well_id: "A1" } },
}, { seed: 7, start_time_s: 100 });

const bytes = serializeTwinTrace(trace);
const replay = replayWorkcellTwin(protocol, workcell, config, trace);
if (!replay.ok) console.error(replay.errors);
```

## Verification

From the repository root:

```sh
npx tsc -p packages/lab-sim/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-sim/tests
```

Tests use only local fixtures, `node:crypto`, and the existing Vitest installation.
