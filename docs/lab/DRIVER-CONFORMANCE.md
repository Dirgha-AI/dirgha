# Dirgha Lab driver conformance kit

<!-- evidence: packages/lab-conformance/tests/conformance.test.ts -->

The driver conformance kit gives instrument vendors and internal driver authors a
single offline test suite for the frozen `LabDriver` boundary. It validates
identity, health, capabilities, calibration, read results, execute vectors and
stop behavior, then emits a deterministic JSON report.

The kit does not connect to hardware by itself. It calls the driver object you
inject. Physical actions on real instruments are skipped unless both
`allowPhysicalExecution: true` and a non-empty `approvalRef` are supplied.

## Run the built-in simulators

```bash
node bin/dirgha.mjs lab conformance simulated-liquid-handler
node bin/dirgha.mjs lab conformance simulated-plate-reader
```

Expected: `passed: true`, seven checks, zero failures. The vectors use a fixed
clock and synthetic samples; no network or hardware is involved.

## Use the TypeScript API

```ts
import {
  runDriverConformance,
  validateDriverConformanceReport,
  type LabDriver,
} from "@dirgha/lab-sdk";

const report = await runDriverConformance(driver satisfies LabDriver, {
  now: () => new Date(),
  readParameters: { sample_id: "conformance-sample" },
  actions: [{
    id: "conformance-read-1",
    capability: "read_status",
    instrument_id: "my-instrument",
    parameters: {},
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: ["conformance environment only"],
  }],
});

const errors = validateDriverConformanceReport(report);
if (!report.passed || errors.length > 0) {
  throw new Error(`Driver conformance failed: ${errors.join("; ")}`);
}
```

## Checks

| Check | Requirement |
|---|---|
| `identity` | Valid `DriverIdentity`; non-empty instrument ID and kind |
| `health` | Valid timestamp and message; state must be `healthy` |
| `capabilities` | Valid manifest, unique action names, healthy capability, identity match |
| `calibration` | Valid record, matching instrument, `valid` status, future `valid_until` |
| `read` | Valid observations/artifacts and matching observation instrument IDs |
| `execute:<id>` | Valid action metadata, declared capability, succeeded result, valid evidence |
| `stop` | `stop()` completes without throwing |

If any preflight check fails, read and execute vectors are skipped. `stop()` is
always attempted. A failed check makes the report fail; skipped physical vectors
remain visible and do not silently count as executed.

## Safety rules

1. Default vectors are read-only.
2. Simulated capabilities may execute deterministic physical vectors.
3. Real physical vectors require explicit opt-in and an approval reference.
4. Preflight failure prevents all read and execute calls.
5. The report records skipped checks separately from passed checks.
6. A conformance pass is a contract result, not a scientific validation or a
   hardware safety certification.

## Report contract

Reports use `dirgha.lab.driver-conformance/1` and contain:

- driver name, mode, instrument ID and kind;
- overall `passed` boolean;
- `total`, `passed`, `failed` and `skipped` counts;
- ordered checks with stable IDs, names, statuses and details.

`validateDriverConformanceReport` rejects inconsistent counts and pass flags.

## Driver contribution gate

Before proposing a driver for inclusion:

1. Implement every `LabDriver` method against the frozen contracts.
2. Add deterministic simulated or recording-transport tests.
3. Run the relevant built-in conformance vector and driver-specific vectors.
4. Store the JSON report with the driver evidence.
5. Document calibration, health, stop and failure semantics.
6. Keep shadow mode non-actuating.
7. Never place credentials in reports, actions, metadata or artifacts.

## Certification records and registries

A passing conformance report can be wrapped in a deterministic certification
record with `certifyDriverReport`. The record hashes the complete canonical
report and snapshots its summary. Reports with skipped physical execution
checks are refused rather than being presented as fully certified.

`createDriverRegistry` validates record shape and uniqueness, and
`verifyDriverRegistry` emits a deterministic verification report. These are
local artifacts only; they do not confer external certification or permission
to operate hardware.

The API uses fixed epoch timestamps when dates are omitted so fixtures remain
reproducible. Production certification records must supply explicit `issued_at`
and `valid_until` values through the TypeScript API and must undergo the
organization's independent review process.
