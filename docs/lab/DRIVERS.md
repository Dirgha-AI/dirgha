# Dirgha Lab instrument drivers (LB1 boundary)

Dirgha Lab drivers implement the frozen `LabDriver` contract in
`@dirgha/lab-contracts` and the connection-oriented `LabDriverAdapter`
boundary in `@dirgha/lab-drivers`.

## Adapter boundary

`LabDriverAdapter` adds an explicit lifecycle on top of `LabDriver`:

| Method | Purpose |
| --- | --- |
| `connect()` | Establish the backend session or report `unavailable` honestly |
| `descriptors()` | Return declarative capability descriptors (action, effect, risk, reversibility) |
| `capabilities()` | Return the frozen `LabCapability` manifest for planning and conformance |
| `execute(command, context?)` | Validate metadata and execute one command; `context.approval_ref` gates physical work |
| `status()` | Report connection state, capability health, and action count |
| `disconnect()` | Drop the session without actuating hardware |

Adapters still implement `identify()`, `health()`, `calibration()`, `read()`,
and `stop()` so they pass `runDriverConformance` and work with
`WorkcellRegistry` unchanged. Transports are always injected for tests.

Every adapter is **shadow by default**. Shadow mode performs no actuation and
sends no transport frame or protocol request.

## SiLA 2 adapter (`Sila2Driver`)

`Sila2Driver` is a clean-room protocol client over an injectable
`Sila2Transport`. The JSON frame envelope (`describe`, `status`, `read`,
`command`) is Dirgha's own minimal wire shape; it does not copy specification
text from the standard, which carries a share-alike documentation license.

- `HttpJsonSila2Transport` maps frames onto the shared guarded
  `HttpJsonTransport` at `POST {endpoint}/sila2/frames`. URL policy is
  unchanged: absolute HTTPS or loopback HTTP only, no credentials, query, or
  fragment, no redirects, bounded timeout and response size.
- Tests use a recorded fixture transport; CI makes no network calls and needs
  no hardware.
- In `supervised` mode, physical descriptors require both the adapter
  `allow_supervised_physical: true` opt-in and a non-empty
  `context.approval_ref`. Missing either fails closed (`PHYSICAL_OPT_IN_REQUIRED`
  or `APPROVAL_REF_REQUIRED`) before any frame is sent.
- When the backend is absent or refuses the session, `connect()` and `status()`
  report `unavailable`, `health()` returns `unavailable`, and execution returns
  `BACKEND_UNAVAILABLE`; nothing is fabricated.

```ts
import { Sila2Driver, HttpJsonSila2Transport } from "@dirgha/lab-drivers";

const driver = new Sila2Driver({
  endpoint: "https://sila.example",
  mode: "supervised",
  transport: new HttpJsonSila2Transport({ endpoint: "https://sila.example" }),
  allow_supervised_physical: true,
  descriptors: [
    { name: "measure", effect: "read", risk: "low", reversible: true },
    { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
  ],
});

await driver.connect();
await driver.execute(dispenseAction, { approval_ref: "approval-123" });
```

## Optional PyLabRobot backend (`PyLabRobotDriver`)

`PyLabRobotDriver` probes an optional local Python backend without installing
anything or adding dependencies. The default probe runs `python3 -c ...` via
`spawnSync` with no shell and a 5-second timeout; tests inject a probe function.

- Missing interpreter or package: `connect()` returns `unavailable`, `health()`
  returns `unavailable`, `execute()` returns `BACKEND_UNAVAILABLE`, and `read()`
  throws `BACKEND_UNAVAILABLE`.
- Backend detected: `connect()` reports the detected version. Supervised
  physical commands still require `allow_supervised_physical` and
  `context.approval_ref`, and then return
  `PYLABROBOT_EXECUTION_UNSUPPORTED` because no hardware command bridge is
  shipped in this slice. No success is fabricated.
- Shadow `execute()` returns `SHADOW_MODE_NO_ACTUATION` without probing.

## Opentrons driver refusal

`OpentronsDriver` remains shadow by default. Supervised execution allows only
`safety_stop`; `run_protocol` is refused with the named reason
`RUN_PROTOCOL_UNSUPPORTED` (`OPENTRONS_RUN_PROTOCOL_REFUSAL`) and sends no
request until it receives a separate safety review.

## Supervised workcell opt-in

`SupervisedWorkcell.run()` requires `approval_ref` for every run. For physical
actions on a driver or workcell with `provenance: "real"`, it additionally
requires `allow_physical_execution: true`; otherwise it fails closed before
calling `execute()`. Approved runs pass `{ approval_ref }` as the driver
execution context.

## Verification

Run only targeted offline suites plus type checks:

```sh
npx vitest run --config vitest.offline.config.ts packages/lab-drivers/tests
npx vitest run --config vitest.offline.config.ts packages/lab-conformance/tests
npx vitest run --config vitest.offline.config.ts packages/lab-shadow/tests
npx vitest run --config vitest.offline.config.ts packages/lab-supervised/tests
npx tsc --noEmit -p tsconfig.json
```

Conformance against the SiLA fixture lives in
`packages/lab-conformance/tests/sila2-conformance.test.ts`; no hardware or live
network is involved. A passing conformance report is a contract result, not a
hardware safety certification.
