# @dirgha/lab-assay

Deterministic, offline assay construction, templating and quality control for Dirgha Lab. Thermostability and fluorescence families share the same fail-closed QC discipline. This package performs no I/O, networking, or hardware access.

## API

```ts
import { runThermostabilityAssay } from "@dirgha/lab-assay";

const result = runThermostabilityAssay({
  campaign_id: "campaign-1",
  protocol_sha256: "a".repeat(64),
  samples: [
    { sample_id: "sample-1", tm_c: 95, replicates: [94.9, 95, 95.1] },
    { sample_id: "sample-2", tm_c: 82, replicates: [81.9, 82, 82.1] },
  ],
  controls: [
    { control_id: "control-1", expected: "pass", observed: "pass", passed: true },
  ],
  provenance: "simulated",
  metadata: { instrument: "offline-fixture" },
});
```

`runThermostabilityAssay(input, options?)` returns an `AssayResult` from `@dirgha/lab-contracts`. Options are:

- `assay_id`: optional non-empty override. Otherwise a deterministic ID is derived from the campaign, protocol, and canonical sample data.
- `max_cv`: optional non-negative finite coefficient-of-variation limit. Default: `0.05` (5%).

### Fluorescence assay

`runFluorescenceAssay(input, options?)` executes the second assay family through the same contract and QC path:

```ts
import { runFluorescenceAssay } from "@dirgha/lab-assay";

const result = runFluorescenceAssay({
  campaign_id: "campaign-1",
  protocol_sha256: "a".repeat(64),
  samples: [
    { sample_id: "sample-1", intensity_au: 1000, replicates: [999, 1000, 1001] },
  ],
  controls: [
    { control_id: "control-1", expected: "pass", observed: "pass", passed: true },
  ],
  provenance: "simulated",
});
```

Samples carry background-corrected `intensity_au` in relative fluorescence units (`RFU`). Options and QC semantics match thermostability: unique non-empty sample IDs, finite intensity and replicates, at least two replicates, CV within `max_cv`, passing controls, and valid protocol/raw artifact hashes. Malformed input throws `FluorescenceAssayInputError`; representable QC failures are returned.

### Assay templates

Templates parameterize replicate count, sample IDs and control inclusion into a contract-valid `LabProtocol`:

```ts
import {
  buildThermostabilityTemplate,
  getAssayTemplate,
  listAssayTemplates,
} from "@dirgha/lab-assay";

const { protocol, metadata } = buildThermostabilityTemplate({
  replicates: 3,
  sampleIds: ["sample-1", "sample-2"],
  includeControl: true, // default
});

// Registry is listed in deterministic ID order.
const templates = listAssayTemplates(); // [{ id: "fluorescence-standard", ... }, ...]
const fluorescence = getAssayTemplate("fluorescence-standard");
```

Every generated protocol passes `validateProtocol`. `metadata` contains the template ID, family, version, replicate/sample/control counts, step count and the canonical `protocol_sha256` of the generated protocol. Invalid options throw `AssayTemplateInputError`. `listAssayTemplates(family?)` and `getAssayTemplate(id)` provide deterministic registry lookup; `buildFluorescenceTemplate` mirrors the thermostability builder.

## QC behavior

- Sample IDs must be non-empty and unique. Duplicate IDs produce failed sample and overall QC.
- `tm_c` and every supplied replicate must be finite numbers.
- Omitted `replicates` default to `[tm_c]`. Production QC requires at least two replicates, so an omitted array produces a valid result with failed QC rather than an exception. An explicitly empty array is malformed input.
- CV is the population standard deviation divided by the absolute mean. A zero-mean, all-zero replicate set has CV `0`; a zero-mean set containing a non-zero value has infinite CV and fails.
- Every control must have `passed: true` for overall QC to pass.
- A supplied `raw_sha256` must be lowercase SHA-256 hex and is preserved. When absent, the raw artifact hash is generated from canonical sample data: JSON with sorted keys `replicates`, `sample_id`, and `tm_c`, with array order preserved.
- The protocol hash must be lowercase SHA-256 hex.
- The final result is checked with `validateAssayResult` before it is returned.

Inputs that cannot be represented by a contract-valid `AssayResult` fail closed by throwing `ThermostabilityAssayInputError`. This includes malformed containers, empty sample IDs, non-finite measurements, invalid hashes, invalid provenance, and malformed metadata. Representable QC failures are returned in `result.qc` and per-sample `qc` fields.

## Determinism

No clock, randomness, environment state, or external service is used. Repeating the same input and options produces the same assay ID, raw artifact hashes, and result.

## Verification

From the repository root:

```sh
npx tsc -p packages/lab-assay/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-assay/tests
```

Licensed under the Apache License, Version 2.0.
