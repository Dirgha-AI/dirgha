# @dirgha/lab-sdk

High-level TypeScript API and JSON-only CLI for deterministic, offline Dirgha Lab workflows. The SDK composes `lab-contracts`, `lab-compiler`, `lab-sim`, `lab-shadow`, `lab-supervised`, `lab-campaign`, `lab-evidence`, `lab-ops`, `lab-drivers`, and `lab-assay`; it adds no network or hardware path.

## TypeScript API

```ts
import {
  initWorkcell,
  loadWorkcell,
  loadProtocol,
  verifyEvidenceFile,
  runShadowRequest,
  runSupervisedRequest,
  runOptimizationCampaign,
} from "@dirgha/lab-sdk";

await initWorkcell("./my-workcell");
const workcell = await loadWorkcell("./my-workcell/workcell.json");
const protocol = await loadProtocol("./my-workcell/protocol.json");
const shadow = await runShadowRequest({
  campaign_id: "shadow-1",
  workcell,
  protocol,
  seal: { scheme: "ed25519-v1", key: privateKeyPem, keyId: "2026-q4" },
});
const verification = await verifyEvidenceFile("./evidence.json", { publicKey: publicKeyPem });
```

`loadWorkcell` and `loadProtocol` validate their files and throw `LabSdkError` for missing files, malformed JSON, or contract violations. `verifyEvidenceFile(path, options?)` forwards `allowUnsigned`, `hmacKey`, `publicKey`, `trustStore`, and `keyId` to `verifyCampaignBundle`. Unsigned `unsigned-dev` evidence is rejected by default; pass `{ allowUnsigned: true }` only for explicit development use. Campaign, shadow and supervised runs default to Ed25519 and require a signing key unless `{ scheme: "unsigned-dev" }` is explicitly supplied.

`runShadowRequest(request)` compiles, simulates, checks offline readiness, reserves resources, and seals evidence without executing an action. `runSupervisedRequest(request)` performs the same checks and then executes through deterministic offline drivers. Supervised requests with `workcell.provenance: "real"` are refused: this SDK cannot actuate hardware.

`runOptimizationCampaign(request)` uses the built-in quadratic instrument: it minimizes the sum of squared parameter values, or maximizes its negation. Each experiment has `cost_cents: 0`; `raw_sha256` hashes canonical `{ parameters, value }` JSON.

## CLI

After building this package, run `node packages/lab-sdk/dist/packages/lab-sdk/src/cli-entry.js <command>` or use the `dirgha-lab-sdk` bin. Every invocation writes one JSON value and nothing else. Exit codes are `0` for success, `1` for domain/QC/verification failure, and `2` for usage, missing-file, initialization, or malformed-JSON failure.

```sh
dirgha-lab-sdk init ./my-workcell
dirgha-lab-sdk check ./my-workcell/workcell.json ./my-workcell/protocol.json
dirgha-lab-sdk compile ./my-workcell/workcell.json ./my-workcell/protocol.json
dirgha-lab-sdk simulate ./my-workcell/workcell.json ./my-workcell/protocol.json
dirgha-lab-sdk shadow ./my-workcell/shadow-request.json
dirgha-lab-sdk assay ./assay-request.json
dirgha-lab-sdk campaign ./campaign-request.json
dirgha-lab-sdk verify ./evidence.json
```

`check` accepts a workcell alone or a workcell and protocol. `compile` and `simulate` take workcell then protocol. The CLI verifies unsigned development evidence; signed evidence requires the TypeScript API with the appropriate key.

## File schemas

All files are UTF-8 JSON. Unknown fields are not used by the SDK. The canonical machine-readable contracts live in `packages/lab-contracts/schemas/`.

### `workcell.json`

```json
{
  "schema": "dirgha.lab.workcell/1",
  "workcell_id": "offline-workcell",
  "provenance": "simulated",
  "instruments": [
    {
      "schema": "dirgha.lab-capability/1",
      "instrument_id": "simulated-plate-reader",
      "kind": "simulated-plate-reader",
      "actions": [
        { "name": "measure", "effect": "read", "risk": "low", "reversible": true }
      ],
      "limits": { "max_replicates": 1000 },
      "health": "healthy",
      "provenance": "simulated"
    }
  ],
  "metadata": { "description": "Optional" }
}
```

Instrument IDs must be unique. Actions are `read`, `simulate`, `physical`, or `safety`; risk is `low`, `moderate`, `high`, or `critical`. Physical actions cannot be low risk. See the generated template for the liquid-handler parameter declarations.

### `protocol.json`

```json
{
  "schema": "dirgha.lab.protocol/1",
  "protocol_id": "thermostability-v1",
  "version": "1.0.0",
  "name": "Offline thermostability assay",
  "steps": [
    {
      "id": "measure-1",
      "action": "measure",
      "instrument": "simulated-plate-reader",
      "parameters": { "sample_id": "sample-1", "tm_c": 62.4, "replicate": 3 },
      "max_duration_s": 1,
      "hazard": "low"
    }
  ],
  "parameters": {},
  "hazards": ["low"],
  "stop_conditions": ["operator_stop", "instrument_fault"]
}
```

Step IDs must be unique. `parameters`, `hazards`, and non-empty `stop_conditions` are required. `max_duration_s` is a positive integer. Each capability-declared parameter is required by the compiler; `{ "min": ..., "max": ... }` declarations enforce inclusive numeric bounds.

### `shadow-request.json`

```json
{
  "campaign_id": "shadow-campaign-1",
  "workcell": { "...": "complete workcell.json object" },
  "protocol": { "...": "complete protocol.json object" },
  "simulation_options": {
    "max_duration_s": 10,
    "faults": [{ "type": "timeout", "action_id": "measure-1", "duration_s": 0.5 }]
  },
  "agent": "optional-agent-name",
  "seal": { "scheme": "ed25519-v1", "key": "-----BEGIN PRIVATE KEY-----\n...", "keyId": "2026-q4" }
}
```

`campaign_id`, `workcell`, and `protocol` are required. Sealing defaults to
`ed25519-v1` and requires `seal.key` (PKCS#8 private key PEM or Web Crypto
CryptoKey). `unsigned-dev` is an explicit development-only opt-in and
`hmac-sha256-dev` is legacy dev-only; both require `seal.key` for HMAC. The
generated starter templates use explicit `unsigned-dev` so the local quickstart
works without keys; replace them with Ed25519 keys for signed evidence. Simulation fault types are `timeout`, `unavailable`, and `parameter_out_of_range`, targeting exactly one `action_id` or `instrument_id`.

### `supervised-request.json`

```json
{
  "campaign_id": "supervised-campaign-1",
  "approval_ref": "approval-example",
  "workcell": { "...": "complete simulated workcell.json object" },
  "protocol": { "...": "complete protocol.json object" },
  "samples": [
    { "sample_id": "sample-1", "kind": "protein", "quantity": 1, "unit": "vial" }
  ],
  "controls": [
    { "control_id": "control-1", "expected": "pass", "observed": "pass", "passed": true }
  ],
  "agent": "optional-agent-name",
  "seal": { "scheme": "ed25519-v1", "key": "-----BEGIN PRIVATE KEY-----\n...", "keyId": "2026-q4" }
}
```

`campaign_id`, non-empty `approval_ref`, `workcell`, `protocol`, and non-empty `samples` are required. Samples require a unique non-empty `sample_id` and `kind`, non-negative finite `quantity`, and non-empty `unit`. Measurement steps must identify a registered `sample_id`; provide `tm_c` (or an equivalent configured driver value through the API). At least two replicates are required for passing assay QC. Controls use the `lab-assay` control schema. A failed control returns valid evidence but a nonzero CLI exit.

### `assay-request.json`

The `assay` command accepts a `ThermostabilityInput` object directly:

```json
{
  "campaign_id": "assay-campaign-1",
  "protocol_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "samples": [
    { "sample_id": "sample-1", "tm_c": 62.4, "replicates": [62.3, 62.4, 62.5] }
  ],
  "controls": [],
  "provenance": "simulated",
  "metadata": { "fixture": "offline" }
}
```

`raw_sha256` is optional on each sample; when omitted the assay package derives it deterministically. The CLI exits nonzero when `qc.passed` is false.

### `campaign-request.json`

```json
{
  "campaign_id": "quadratic-1",
  "objective": {
    "metric": "quadratic_error",
    "direction": "minimize",
    "bounds": { "x": { "min": -5, "max": 5 }, "y": { "min": -5, "max": 5 } },
    "max_experiments": 9,
    "max_cost_cents": 100,
    "max_duration_s": 30,
    "target": 0
  },
  "policy": "grid",
  "seed": 42,
  "seal": { "scheme": "ed25519-v1", "key": "-----BEGIN PRIVATE KEY-----\n...", "keyId": "2026-q4" }
}
```

`campaign_id`, `objective`, and `policy` are required. Campaign sealing defaults
to Ed25519 and requires a signing key; use `"seal": { "scheme": "unsigned-dev" }`
only for explicit development-only evidence. Policies are `random`, `grid`, and `kernel-ucb`; `seed` is a non-negative 32-bit integer and defaults to `0`. Objective fields are `metric`, `direction` (`minimize` or `maximize`), non-empty numeric `bounds`, positive integer `max_experiments`, and optional finite `target`, non-negative `max_cost_cents`, and positive `max_duration_s`.

### `evidence.json`

An evidence file is a complete `CampaignEvidenceBundle` returned by shadow, supervised, or campaign execution. It contains `schema`, `manifest`, append-only `events`, a sealed `receipt`, and `artifacts`. Verification checks the canonical manifest hash, every event hash/link, receipt head/cursor, artifact metadata, and signature policy. Ed25519 is the default; `unsigned-dev` is rejected unless explicitly accepted as development-only. The fleet CLI reads `DIRGHA_FLEET_PRIVATE_KEY` / `DIRGHA_FLEET_PUBLIC_KEY` / `DIRGHA_FLEET_TRUST_STORE` (or explicit flags).

## Build and verification

From the repository root:

```sh
npx tsc -p packages/lab-sdk/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-sdk/tests
```

`tsconfig.json` uses `rootDir: "../.."` and `outDir: "dist"`, so the package entry is `dist/packages/lab-sdk/src/index.js` relative to this package.

Licensed under the Apache License, Version 2.0.
