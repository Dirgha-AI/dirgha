# Lab driver template

A complete, minimal `LabDriver` package you can copy when writing a new
instrument adapter. It implements a simulated **temperature logger** with one
read action, `read_temperature`.

No hardware, network transport, credentials or new dependencies are involved.
Every value is validated against the frozen contracts in
`packages/lab-contracts` before it is returned.

## Layout

| File | Purpose |
| --- | --- |
| `package.json` | Private `@dirgha/lab-driver-template` package, Apache-2.0. |
| `tsconfig.json` | TypeScript config for `src/` and `tests/`; `rootDir` is the repository root because the template imports the lab packages by relative path. |
| `src/index.ts` | `TemperatureLoggerDriver implements LabDriver` with injected clock, identity, health, capability, calibration, read, execute and stop. |
| `tests/driver.test.ts` | Contract tests, conformance pass/fail tests and failure-path tests. |

## Run it

From the repository root:

```bash
npx tsc -p examples/lab-driver-template/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts examples/lab-driver-template
```

## Copy it

1. Copy the directory to your driver location and rename the package.
2. Replace `TemperatureLoggerDriver` with your instrument class and
   `read_temperature` with your real action name. Keep the `LabDriver` method
   signatures unchanged.
3. Keep the clock injectable. Tests and conformance must be deterministic.
4. Replace the simulated observation with your instrument's read path. If the
   instrument is real, the driver's `mode` must be `supervised` and the
   deployment needs the separately reviewed supervised runtime; this template
   is simulation-only.
5. Point imports at the published `@dirgha/lab-contracts` / `@dirgha/lab-sdk`
   packages (or your monorepo paths) and narrow `rootDir` to `src` once you no
   longer import sibling packages by relative path.
6. Add your own conformance vectors and keep the JSON report with your driver
   evidence.

## Conformance

```ts
import { runDriverConformance, validateDriverConformanceReport } from "@dirgha/lab-sdk";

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
if (!report.passed || errors.length > 0) throw new Error(errors.join("; "));
```

A conformance pass is a contract result. It is not a scientific validation,
a hardware safety certification, or permission to operate an instrument.

## Boundary

- Simulated provenance only; observations must never be presented as real
  measurements.
- No hardware addresses, credentials, network calls or real sample data.
- `stop()` must remain safe and idempotent.
- Never place secrets in reports, actions, metadata or artifacts.

See [`docs/lab/TUTORIAL-DRIVER-AUTHOR.md`](../../docs/lab/TUTORIAL-DRIVER-AUTHOR.md)
and [`docs/lab/DRIVER-CONFORMANCE.md`](../../docs/lab/DRIVER-CONFORMANCE.md).
