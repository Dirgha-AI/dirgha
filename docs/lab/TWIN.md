# Deterministic Workcell Twin

<!-- evidence: packages/lab-sim/tests/twin.test.ts -->

`@dirgha/lab-sim` provides an offline, deterministic workcell twin for
simulation and replay. It is a **synthetic bookkeeping model** for plate maps,
well volumes, simulated time, temperature evolution, fault injection and
hash-chained traces. It is **not** a physics-validated model, not a
computational-fluid-dynamics or thermal simulator, and not evidence that any
physical action occurred. Every twin report has `simulated: true`.

## What the twin models

- **Plate maps and volumes** — one or more rectangular plates (`rows` ×
  `columns`), row-major well IDs (`A1`, `A2`, ...), per-plate capacity and
  optional initial well volumes/temperatures/contents. Liquid actions
  (`dispense`, `transfer`, `aspirate`) move deterministic volumes between wells
  and track sample contents.
- **Timing** — each action advances simulated time by `max_duration_s`, or by
  `parameters.duration_s` for thermal actions when present. The injected clock
  is the only source of time; the twin never reads wall-clock time.
- **Temperature evolution** — thermal actions (`incubate`, `hold`, `heat`,
  `cool`, `amplify`) approach the commanded `temperature_c` at a synthetic
  linear `thermal_rate_c_per_s` (default `1 C/s`). This is simple deterministic
  bookkeeping, not a physical thermal model.
- **Measurement draws** — read actions sample `rng.next()` for each reading and
  record the draw in the trace. `measurement_noise_c` (default `0`) converts the
  draw into synthetic noise.

## Injected clock and RNG

`TwinOptions` accepts `clock` (`now_s()` / `advance_s(seconds)`) and `rng`
(`next()` in `[0, 1)`). Defaults are `DeterministicClock(start_time_s)` and
`SeededRng(seed)` (mulberry32), so identical inputs produce identical traces.
The report records `clock_source` and `rng_source` as `injected` or
`deterministic`.

## Fault matrix

Each fault targets exactly one `action_id` or `instrument_id`; action targets
take precedence over instrument targets, and each fault triggers at most once on
the first matching action. Outcomes are recorded in `fault_outcomes` in the
configured order.

| Fault type | Deterministic outcome |
| --- | --- |
| `pipette_failure` | Action fails; no volume moves. |
| `temperature_drift` | Action fails; `delta_c` (default `5`) is added to the targeted plate/wells (or action targets, or all wells). |
| `missed_step` | Action is skipped; no time or state changes; `action_skipped` event. |
| `volume_short` | Action fails after delivering `(1 - shortfall_fraction)` of the requested volume (default fraction `0.5`); details record requested/delivered volumes. |

Untriggered faults (for example because `max_duration_s` stopped the run first)
appear as `triggered: false`, `outcome: "not_triggered"`.

## Trace integrity and replay

Each event is hash-chained with `SHA-256(canonicalJson(event without hash))`
and linked through `previous_hash`. The report includes `trace_sha256` over the
canonical report content, plus the recorded `faults`, `seed`, `start_time_s`,
`max_duration_s` and `config_sha256`.

- `verifyWorkcellTwinTrace(report)` checks the schema, model, `simulated: true`,
  `trace_sha256`, event sequence links and event hashes. It is an offline
  integrity check and does not rerun the model.
- `replayWorkcellTwin(protocol, workcell, config, recorded, options?)` verifies
  the recorded trace, reruns the twin with the recorded inputs, and requires the
  canonical serialization to be byte-identical. Tampered traces fail
  verification; changed inputs or mismatched injected clock/RNG instances fail
  the byte-identity check.
- `serializeTwinTrace(report)` returns canonical JSON with a trailing newline.
  Golden trace snapshots are compared byte-for-byte in the test suite.

Injected clock/RNG traces need fresh equivalent instances passed to replay;
otherwise deterministic defaults are used and a mismatch is reported.

## Honesty boundaries

- No claim of a "physics-validated twin", calibration, wet-lab accuracy or
  scientific validity.
- No hardware or network access; the twin is simulation-only.
- Reports are deterministic artifacts for testing and replay, not experimental
  evidence.

## Verification

```sh
npx tsc -p packages/lab-sim/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-sim/tests
```

Golden trace: `packages/lab-sim/tests/golden/twin-trace.json`.
