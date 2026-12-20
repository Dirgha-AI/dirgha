# Tutorial: author a Lab protocol

This tutorial writes a `dirgha.lab.protocol/1` document, validates and compiles
it against the reference workcell, runs it through the offline CLI, and bundles
it as a protocol pack. Nothing here executes on hardware or performs a real
measurement.

References: [Protocol library](PROTOCOL-LIBRARY.md),
[Protocol packs](PROTOCOL-PACKS.md), [Quickstart](QUICKSTART.md), and the frozen
contracts in `packages/lab-contracts`.

Prerequisites: Node.js 22+, `npm ci` already run, and the Lab SDK built:

```bash
npm run build:lab-sdk
```

## 1. Write the protocol

Create `my-protocol.json`. A protocol is data: schema, identity, steps,
parameters, hazards and stop conditions.

```json
{
  "schema": "dirgha.lab.protocol/1",
  "protocol_id": "tutorial-single-sample-melt",
  "version": "1.0.0",
  "name": "Single-sample thermostability tutorial assay",
  "steps": [
    {
      "id": "dispense-sample",
      "action": "dispense",
      "instrument": "simulated-liquid-handler",
      "parameters": { "sample_id": "tutorial-sample", "volume_ul": 10 },
      "preconditions": ["liquid handler is healthy and calibrated"],
      "max_duration_s": 1,
      "hazard": "moderate"
    },
    {
      "id": "measure-sample",
      "action": "measure",
      "instrument": "simulated-plate-reader",
      "parameters": { "sample_id": "tutorial-sample", "replicate": 2, "tm_c": 55.0 },
      "preconditions": ["dispense-sample succeeded"],
      "max_duration_s": 1,
      "hazard": "low"
    }
  ],
  "parameters": {
    "replicates": 2,
    "dispense_volume_ul": 10,
    "measurement_unit": "C"
  },
  "hazards": ["moderate"],
  "stop_conditions": ["operator_stop", "instrument_fault", "approval_missing_or_expired"],
  "metadata": {
    "assay_kind": "thermostability",
    "scientific_status": "synthetic tutorial data; not a validated scientific protocol"
  }
}
```

Rules enforced by `validateProtocol`:

- `steps` is non-empty and every step `id` is unique;
- every step has a non-empty `action` and a `parameters` object;
- `max_duration_s`, when present, is a positive integer;
- `hazards` contains known risk levels;
- `stop_conditions` is a non-empty string array.

All steps are simulated. Do not put hardware addresses, credentials, network
calls, patient data or real sample identifiers in a protocol.

## 2. Validate it

Use the frozen validator directly:

```ts
import { readFileSync } from "node:fs";
import { validateProtocol } from "@dirgha/lab-contracts";

const protocol = JSON.parse(readFileSync("my-protocol.json", "utf8"));
const errors = validateProtocol(protocol);
if (errors.length > 0) throw new Error(errors.join("; "));
```

`validateProtocol` is structural and fail-closed. It is not a scientific
review.

## 3. Compile against the reference workcell

The reference workcell declares a simulated liquid handler (`dispense`) and a
simulated plate reader (`measure`):

```bash
node bin/dirgha.mjs lab check examples/lab-workcell/workcell.json my-protocol.json
node bin/dirgha.mjs lab compile examples/lab-workcell/workcell.json my-protocol.json
```

Expected: `ok: true`, two compiled actions, and a source hash over the
canonical protocol. `check` validates the workcell too; `compile` emits the
`CompilationResult` JSON.

Common compiler diagnostics and their fixes:

| Diagnostic | Fix |
| --- | --- |
| `UNKNOWN_INSTRUMENT` | The step names an instrument the workcell does not declare. |
| `UNKNOWN_ACTION` | The action is not declared by that instrument. |
| `AMBIGUOUS_CAPABILITY` | Name the `instrument` on the step, or remove the duplicate action. |
| `MISSING_PARAMETER` | Supply every parameter the capability declares. |
| `PARAMETER_OUT_OF_RANGE` | Keep numeric values inside the declared `min`/`max`. |
| `PHYSICAL_LOW_RISK` | Physical actions must be `moderate` risk or higher. |

The compiler never throws for malformed protocol or workcell input; it returns
`ok: false` with errors.

## 4. Simulate

```bash
node bin/dirgha.mjs lab simulate examples/lab-workcell/workcell.json my-protocol.json
```

Expected: `ok: true`, two completed actions, and a deterministic simulated
duration of two seconds (one per step). Simulation executes no driver and takes
no measurement.

## 5. Run shadow mode

Shadow mode takes a **request** with the workcell and protocol embedded, not
two paths. Build one:

```js
// make-shadow-request.mjs
import { readFileSync, writeFileSync } from "node:fs";

const workcell = JSON.parse(readFileSync("examples/lab-workcell/workcell.json", "utf8"));
const protocol = JSON.parse(readFileSync("my-protocol.json", "utf8"));

writeFileSync("my-shadow-request.json", `${JSON.stringify({
  campaign_id: "tutorial-shadow",
  workcell,
  protocol,
  agent: "tutorial",
  seal: { scheme: "unsigned-dev" },
}, null, 2)}\n`);
```

```bash
node make-shadow-request.mjs
node bin/dirgha.mjs lab shadow my-shadow-request.json > my-shadow-result.json
```

Expected: `ok: true`, two succeeded simulated actions, no observations, and a
campaign evidence bundle. Shadow mode compiles, simulates, checks readiness,
reserves resources and seals evidence **without calling any driver execute
path**. Extract the embedded evidence and verify it:

```bash
node --input-type=module -e "import fs from 'node:fs'; const r=JSON.parse(fs.readFileSync('my-shadow-result.json','utf8')); if(!r.ok) process.exit(1); fs.writeFileSync('my-shadow-evidence.json', JSON.stringify(r.evidence,null,2)+'\n');"
node bin/dirgha.mjs lab verify my-shadow-evidence.json --allow-unsigned
```

Expected: `ok: true`, `trust: "unsigned-dev"`. Unsigned evidence is rejected
without `--allow-unsigned`; the request explicitly opts into development-only
unsigned evidence. That proves schema and hash-chain consistency, not signer
identity. For signed evidence use `seal: { scheme: "ed25519-v1", key }` and
verify with `--public-key` or `--trust-store`.

## 6. Run the one-command demo

```bash
node bin/dirgha.mjs lab demo ./demo-workcell
```

This runs the complete offline loop in a fresh directory: init, load, compile,
simulate, shadow, evidence verification, supervised assay, optimization
campaign, driver conformance and scheduling. It emits a
`dirgha.lab.demo/1` report with one stage per step and an overall `ok`. It
refuses to overwrite an existing directory and contacts no hardware, network or
payment system.

## 7. Bundle it as a protocol pack

A protocol pack is a portable manifest with embedded protocols. Create
`my-protocol-pack.json`:

```json
{
  "schema": "dirgha.lab.protocol-pack/1",
  "pack_id": "tutorial-single-sample-melt",
  "version": "1.0.0",
  "name": "Tutorial single-sample thermostability pack",
  "description": "Offline tutorial pack with one simulated protocol.",
  "license": "Apache-2.0",
  "authors": ["Your Name"],
  "protocols": [ /* paste the complete my-protocol.json object here */ ],
  "metadata": { "safety_boundary": "simulation-only" }
}
```

Then review and bundle locally:

```bash
node bin/dirgha.mjs lab pack review my-protocol-pack.json
node bin/dirgha.mjs lab pack bundle my-protocol-pack.json
```

`review` checks the manifest structure, each protocol contract, and (when
workcells are supplied) compilation. `bundle` emits a
`dirgha.lab.protocol-pack-submission/1` with `status`
`ready-for-review` or `rejected`. `ready-for-review` is not approved,
accepted or published, and nothing is uploaded.

The same steps through the TypeScript API:

```ts
import { createProtocolPackSubmission, loadProtocolPack, reviewProtocolPack } from "@dirgha/lab-sdk";
import { loadWorkcell } from "@dirgha/lab-sdk";

const manifest = loadProtocolPack("my-protocol-pack.json");
const workcell = await loadWorkcell("examples/lab-workcell/workcell.json");
const review = reviewProtocolPack(manifest, { workcells: [workcell] });
const submission = createProtocolPackSubmission(manifest, { workcells: [workcell] });
```

Loader failures are typed `ProtocolPackLoadError` with `FILE_NOT_FOUND`,
`READ_FAILED`, `MALFORMED_JSON` or `INVALID_MANIFEST` (indexed diagnostics in
`errors`).

## 8. Boundary

Compiling, simulating, shadowing and packing are not execution or scientific
validation. A passing result means the protocol is structurally valid, resolves
to declared simulated capabilities, and (when requested) compiles. It does not
establish biological plausibility, reproducibility, statistical power,
calibration, sample identity, biosafety, licence compatibility or regulatory
compliance. Real work needs domain-expert review, calibrated instruments,
human approval and a supervised runtime.
