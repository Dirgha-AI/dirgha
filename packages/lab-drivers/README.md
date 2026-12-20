# @dirgha/lab-drivers

Vendor-neutral instrument driver boundary for Dirgha Lab. The Opentrons Flex / OT-2
adapter is **shadow by default**. This MVP performs no protocol execution.

## Adapter boundary

`LabDriverAdapter` extends the frozen `LabDriver` contract with `connect()`,
`descriptors()`, `status()`, and `disconnect()`. All adapters default to shadow
mode and perform no actuation or transport calls there. See
`docs/lab/DRIVERS.md` for the full boundary, the clean-room SiLA 2 adapter, the
optional PyLabRobot Python probe, and supervised physical opt-in rules.

## Safety model

- `shadow` (default): `execute()` always returns `SHADOW_MODE_NO_ACTUATION` without
  calling the transport. `stop()` is local only.
- `supervised`: only `safety_stop` can execute, using
  `POST /runs/{run_id}/actions/stop` with an empty JSON object. `run_protocol` is
  advertised for planning but returns `RUN_PROTOCOL_UNSUPPORTED` without a request.
- `stop()` uses the configured `run_id` in supervised mode; without one it is local.
- `simulation` and `autonomous` are deliberately not accepted by this adapter.
- Calibration absence is explicit (`status: "missing"`). Configured records are
  checked with the shared contract validator; this MVP does not infer hardware safety
  from a calibration record.

## HTTP boundary

`NodeFetchHttpJsonTransport` accepts only absolute HTTPS URLs or HTTP on loopback.
It rejects URL credentials, query strings and fragments, follows no redirects, has a
10-second default timeout and a 1 MiB response limit. It sends no credentials and
never logs requests. Inject `HttpJsonTransport` for offline use; the same URL policy is
enforced when constructing a driver.

Read endpoints expect the frozen driver contracts:

| Method | Path | Expected body |
| --- | --- | --- |
| `GET` | `/robot` | `DriverIdentity` (`instrument_id`, `kind`, optional firmware/model/serial) |
| `GET` | `/health` | `DriverHealth` (`state`, `checked_at`, `message`) |
| `GET` | `/runs` | Array of run objects, or `{ "runs": [...] }` |
| `GET` | `/runs/{id}` | Run object |

`read()` delegates to `listRuns()`. Read results and extended driver results include
sanitized `metadata` containing status, allowlisted response headers and raw response
data. Secret-shaped fields and authorization text are redacted. Identity, health and
calibration use the shared validators in `@dirgha/lab-contracts`.

```ts
import { OpentronsDriver } from "./src/index.js";

const driver = new OpentronsDriver({
  base_url: "http://127.0.0.1:31950",
  mode: "supervised",
  run_id: "run-123",
});

await driver.identify();
await driver.health();
const runs = await driver.listRuns();
await driver.stop();
```

## Verification

```sh
npx tsc -p packages/lab-drivers/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-drivers/tests
```

Tests inject a recording transport or stub `fetch`; they make no network calls and
need no hardware or additional dependencies.
