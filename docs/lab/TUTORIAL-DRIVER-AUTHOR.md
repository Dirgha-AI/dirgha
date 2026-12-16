# Tutorial: author a Lab driver

This tutorial takes you from a copy of the driver template to a certified,
registered simulated driver. It uses the same offline tooling that
`examples/lab-driver-template` uses, and it never touches hardware.

The example instrument is a **temperature logger** with one read action,
`read_temperature`. Replace the names and the read path with your own
instrument's.

- [Driver conformance](../lab/DRIVER-CONFORMANCE.md) is the contract reference.
- [`examples/lab-driver-template`](../../examples/lab-driver-template) is the
  code you start from.

## 1. Copy the template

From the repository root:

```bash
cp -r examples/lab-driver-template examples/lab-driver-my-instrument
```

Then edit the copy:

| Keep | Change |
| --- | --- |
| The `LabDriver` method signatures from `packages/lab-contracts/src/driver.ts` | `name`, the capability `kind`, action names and parameter declarations |
| Injected `clock`, validation of identity/health/calibration | The simulated read values and the default instrument ID |
| `structuredClone` when returning internal records | Imports, once your driver lives outside this repository |

`package.json` is `private: true` with `license: "Apache-2.0"`. The template's
`tsconfig.json` uses `rootDir: "../.."` because it imports the lab packages by
relative path; narrow it to `src` when your driver has its own package
boundary.

## 2. Implement the driver

A driver implements seven methods. Keep them deterministic and fail closed.

```ts
import type { LabDriver } from "@dirgha/lab-contracts";

export class TemperatureLoggerDriver implements LabDriver {
  readonly name = "temperature-logger";
  readonly mode = "simulation" as const;   // "supervised" for real hardware

  async identify()   { /* stable instrument_id, kind, model, firmware, serial */ }
  async health()     { /* healthy | degraded | unavailable | unknown + timestamp */ }
  capabilities()     { /* declarative actions, effects, risk, limits, provenance */ }
  async calibration(){ /* current record for this instrument_id */ }
  async read(parameters)  { /* observations + raw artifacts */ }
  async execute(action)   { /* one compiled action -> result */ }
  async stop()       { /* idempotent, safe, no throw on a second call */ }
}
```

Rules the template demonstrates:

1. **Inject the clock.** Never call `new Date()` inside the driver when a
   deterministic test could inject one. The conformance suite compares
   `calibration.valid_until` with `options.now`.
2. **Validate before returning.** Run `validateDriverIdentity`,
   `validateDriverHealth`, `validateCapability`, `validateCalibrationRecord`
   and `validateObservation` on produced records, and throw a `TypeError` if
   they fail.
3. **Match identity everywhere.** `capabilities().instrument_id/kind` and
   every observation's `instrument_id` must equal `identify()`.
4. **Declare metadata exactly.** A compiled action's `effect`, `risk` and
   `reversible` must equal the capability action's declaration.
5. **Fail as data, not exceptions, in `execute`.** Return
   `{ status: "failed", observations: [], artifacts: [], error: { code, message } }`
   with a stable code such as `UNSUPPORTED_CAPABILITY`.
6. **No hardware, network, credentials or real sample data** in a simulated
   driver. The template has no transport at all.

Run the package tests:

```bash
npx tsc -p examples/lab-driver-template/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts examples/lab-driver-template
```

## 3. Run conformance

`runDriverConformance` performs preflight checks (identity, health,
capabilities, calibration). If any fails, read and execute vectors are
**skipped**; `stop()` is always attempted.

```ts
import {
  runDriverConformance,
  validateDriverConformanceReport,
} from "@dirgha/lab-sdk";

const report = await runDriverConformance(driver, {
  now: () => new Date("2026-01-01T00:00:00.000Z"),
  readParameters: { sample_id: "conformance-sample" },
  actions: [{
    id: "conformance-read-1",
    capability: "read_temperature",
    instrument_id: "temperature-logger-01",
    parameters: { sample_id: "conformance-sample" },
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

Expected on a healthy simulated driver: seven checks, `passed: true`,
`summary.failed: 0`. Store the JSON report as driver evidence.

The CLI runs the two built-in simulator vectors:

```bash
node bin/dirgha.mjs lab conformance simulated-liquid-handler
node bin/dirgha.mjs lab conformance simulated-plate-reader
```

Failure cases worth testing explicitly, as the template does:

- an **expired or invalid calibration** makes the report fail and skips read;
- an **unsupported action** returns a failed execute result with
  `UNSUPPORTED_CAPABILITY`;
- **mismatched action metadata** returns `CAPABILITY_METADATA_MISMATCH`.

## 4. Certify the report

A passing report can be wrapped in a deterministic certification record:

```ts
import { certifyDriverReport } from "@dirgha/lab-sdk";

const certification = certifyDriverReport(report, {
  level: "simulated",                       // "contract" | "simulated" | "supervised"
  issued_at: "2026-01-01T00:00:00.000Z",
  valid_until: "2026-04-01T00:00:00.000Z",
  notes: "Offline conformance against the temperature-logger template.",
});
```

What `certifyDriverReport` enforces:

- the report first passes `validateDriverConformanceReport`;
- `passed` must be `true`;
- `driver.instrument_id` and `driver.kind` must be non-null;
- reports with **skipped physical execution checks** are refused;
- the certification digest is SHA-256 over the complete canonical report, so
  key insertion order does not change it;
- when dates are omitted, fixed epoch defaults are used
  (`1970-01-01T00:00:00.000Z` to `1970-01-02T00:00:00.000Z`) purely for
  reproducible fixtures. Production records must supply real `issued_at` and
  `valid_until` values and go through independent review.

The CLI equivalent:

```bash
node bin/dirgha.mjs lab conformance simulated-liquid-handler > conformance-report.json
node bin/dirgha.mjs lab certify conformance-report.json > certification.json
```

## 5. Add the driver to a registry

There are two different registries. Use both for different reasons.

### Runtime registry (`WorkcellRegistry`, `packages/lab-ops`)

The runtime registry tracks live drivers and readiness:

```ts
import { WorkcellRegistry } from "@dirgha/lab-ops";

const registry = new WorkcellRegistry();
await registry.register(driver);              // identifies first; duplicates refused
await registry.requireReady("temperature-logger-01"); // health + calibration checks
```

### Certification registry (`packages/lab-conformance`)

The certification registry is a portable JSON artifact of certified drivers:

```ts
import { createDriverRegistry, verifyDriverRegistry } from "@dirgha/lab-sdk";

const driverRegistry = createDriverRegistry([certification], {
  registry_id: "example-drivers",
  updated_at: "2026-01-01T00:00:00.000Z",
});

const verification = verifyDriverRegistry(driverRegistry);
if (!verification.passed) throw new Error("Driver registry verification failed");
```

```bash
node bin/dirgha.mjs lab registry verify registry.json
```

Uniqueness rules: certification IDs are unique, and each
`(driver_name, instrument_id, level)` tuple appears once. Both registries are
local artifacts. Neither confers external certification.

## 6. The physical-hardware boundary

The template is `mode: "simulation"`. A real instrument changes the contract
in ways that a filename or a JSON flag cannot:

1. Set `mode` to `"supervised"` and implement every method against the frozen
   contracts. A real deployment needs a separately reviewed supervised
   runtime; the offline SDK refuses `provenance: "real"` workcells.
2. Conformance skips physical vectors unless the capability provenance is not
   `simulated` **and** the caller supplies both
   `allowPhysicalExecution: true` and a non-empty `approvalRef`. Those two
   options are an approval boundary, not a safety interlock.
3. A conformance pass is a contract result, not a scientific validation or a
   hardware safety certification. A certification record is a local artifact,
   not permission to operate hardware.
4. Calibration, emergency stop, interlocks, sample identity, network egress,
   audit retention and operator training belong to the deploying
   organization's site acceptance process.
5. Never put credentials in reports, actions, metadata or artifacts. Keep
   evidence keys in the approved key store, and keep shadow mode
   non-actuating.

See [DRIVER-CONFORMANCE.md](DRIVER-CONFORMANCE.md), [QUICKSTART.md](QUICKSTART.md)
and [`examples/lab-workcell/README.md`](../../examples/lab-workcell/README.md)
for the deployment boundary.
