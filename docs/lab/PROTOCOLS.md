# Protocol authoring, compile v2, signed packs, and interchange

This document covers the LB2 protocol authoring/compile v2 slice in
`@dirgha/lab-contracts`, `@dirgha/lab-compiler`, `@dirgha/lab-protocols`, and
`@dirgha/lab-packs`. Everything is offline, deterministic, and simulated: it
performs no I/O, network access, hardware control, or scientific validation.

## Authoring schema v1

Schema id: `dirgha.lab.protocol-authoring/1`
(JSON Schema: `packages/lab-contracts/schemas/protocol-authoring.v1.schema.json`).

The authoring document is JSON (no YAML dependency is used). It adds typed
parameters with units, protocol-level preconditions, stop conditions, and steps
on top of the frozen `dirgha.lab.protocol/1` contract.

| Field | Rules |
|---|---|
| `schema` | Exactly `dirgha.lab.protocol-authoring/1`. |
| `protocol_id`, `version`, `name` | Non-empty strings. |
| `parameters` | Map of declaration name to `{ type, value, unit?, min?, max?, enum? }`. `type` is `number`, `string`, `boolean`, `volume`, `temperature`, or `time`. |
| `preconditions` | Non-empty array of non-empty strings. Applied to every compiled action. |
| `steps` | Non-empty array of steps with unique `id`, `action`, optional `instrument`, required `parameters`, optional `preconditions`, `postconditions`, positive integer `max_duration_s`, and `hazard`. |
| `hazards` | Non-empty array of `low`, `moderate`, `high`, `critical`. |
| `stop_conditions` | Non-empty array of non-empty strings. |
| `metadata` | Optional JSON object. |

### Typed parameters and units

Quantity parameter declarations require a `unit` and a finite `value`:

| Dimension | Allowed units | Base unit |
|---|---|---|
| `volume` | `nL`, `uL`, `mL`, `L` | `uL` |
| `temperature` | `C`, `K`, `F` | `C` |
| `time` | `ms`, `s`, `min`, `h` | `s` |

Bounds (`min`/`max`) and `value` are expressed in the declared unit and checked
inclusively. Non-dimension parameters (`number`, `string`, `boolean`) reject
`unit`; string/boolean parameters reject numeric bounds.

Step parameter values may be:

- plain JSON literals (finite numbers, strings, booleans, arrays, objects);
- `{ "$ref": "<parameter-name>" }` to bind a declared parameter;
- `{ "$quantity": { "type": "volume" | "temperature" | "time", "value": number, "unit": string } }`
  for an inline typed quantity.

Reserved expressions must appear alone at the top level of a step parameter.
Combining `$ref` and `$quantity`, mixing them with literal fields, or nesting
them inside a literal fails closed.

### Named validation errors

`validateProtocolAuthoring(raw)` returns `string[]`; each diagnostic starts with
a stable code. Malformed input never throws. Examples:

- `INVALID_SCHEMA`, `UNKNOWN_FIELD`, `INVALID_AUTHORING`
- `UNKNOWN_PARAMETER_TYPE`, `INVALID_PARAMETER_DECLARATION`,
  `INVALID_PARAMETER_VALUE`, `INVALID_PARAMETER_BOUND`, `INVALID_PARAMETER_ENUM`
- `UNKNOWN_UNIT`, `UNIT_MISMATCH`, `UNIT_NOT_ALLOWED`
- `AMBIGUOUS_PARAMETER_VALUE`, `INVALID_PARAMETER_REFERENCE`,
  `UNKNOWN_PARAMETER_REF`, `INVALID_QUANTITY`, `NESTED_PARAMETER_EXPRESSION`
- `INVALID_PRECONDITIONS`, `INVALID_STOP_CONDITIONS`, `INVALID_HAZARDS`,
  `INVALID_STEPS`, `INVALID_STEP`, `DUPLICATE_STEP_ID`

## Deterministic compile v2

`compileProtocolAuthoring(input, workcell)` validates the authoring document,
lowers it to `dirgha.lab.protocol/1` (typed quantities convert to base-unit
numbers), then runs the existing fail-closed workcell compiler. It never throws
for malformed input.

The result is an `AuthoringCompilationResult`:

- `ok`, `errors`, `warnings`;
- `plan`: `dirgha.lab.compiled-protocol/2` or `null`;
- `canonical_json`: canonical JSON serialization of the compiled plan
  (recursively sorted object keys, unchanged array order, UTF-8);
- `sha256`: SHA-256 of the canonical plan excluding `plan_sha256`; equals
  `plan.plan_sha256`.

Compiled plan fields:

- `source`: `protocol_id`, `version`, `authoring_sha256`, `protocol_sha256`;
- `units`: base units `{ volume: "uL", temperature: "C", time: "s" }`;
- `preconditions` and `stop_conditions`;
- `actions`, `required_instruments`, `estimated_duration_s`, `warnings`;
- `plan_sha256`.

Every action's `preconditions` contains the deduplicated protocol-level
preconditions followed by that step's preconditions. Compiler errors keep their
named codes (`UNKNOWN_INSTRUMENT`, `UNKNOWN_ACTION`, `AMBIGUOUS_CAPABILITY`,
`MISSING_PARAMETER`, `PARAMETER_OUT_OF_RANGE`, `PHYSICAL_LOW_RISK`, and so on).
`verifyCompiledProtocolV2(plan)` re-derives `plan_sha256` and reports
`PLAN_HASH_MISMATCH` on tampering.

Golden snapshot and determinism tests live in
`packages/lab-compiler/tests/authoring.test.ts` with
`packages/lab-compiler/tests/golden/authoring-melt.plan.json`.

## Signed, versioned protocol packs

Unsigned pack manifests remain `dirgha.lab.protocol-pack/1` with the existing
review and submission APIs. Signed packs use envelope schema
`dirgha.lab.protocol-pack-signed/1`:

```ts
import { generateKeyPairSync } from "node:crypto";
import {
  signProtocolPack,
  verifySignedProtocolPack,
  serializeSignedProtocolPack,
} from "@dirgha/lab-packs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const signed = signProtocolPack(manifest, {
  key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  key_id: "lab-key-1",
});
const result = verifySignedProtocolPack(signed, {
  publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
});
```

The envelope contains `format_version: 1`, the embedded manifest,
`manifest_sha256` (canonical JSON hash), `version_metadata` (`pack_id`,
`pack_version`, `manifest_schema`, `protocol_count`), and an Ed25519 signature
over a domain-separated canonical input binding the manifest hash, version
metadata, scheme, and key id. Signing reuses the shared Ed25519 helpers in
`@dirgha/lab-evidence` (PEM or Web Crypto keys).

`verifySignedProtocolPack` fails closed and never throws. Named errors include
`INVALID_SIGNED_PACK`, `INVALID_MANIFEST`, `MANIFEST_HASH_MISMATCH`,
`VERSION_METADATA_MISMATCH`, `INVALID_PUBLIC_KEY`, and `INVALID_SIGNATURE`.
Signing throws `ProtocolPackSigningError` with codes `INVALID_MANIFEST`,
`INVALID_KEY_ID`, or `INVALID_SIGNING_KEY`. `serializeSignedProtocolPack`
produces deterministic canonical JSON.

A passing signature proves only that the holder of the private key signed the
canonical manifest and version metadata. It is not scientific approval, a
licence grant, or execution permission.

## Optional interchange adapters

`@dirgha/lab-protocols` exposes a `ProtocolInterchangeAdapter` interface with
`importProtocol(text)` and `exportProtocol(protocol)` plus two clean-room
minimal fixture adapters:

- `ANIML_MINIMAL_ADAPTER` (`animl-minimal-xml`): a small XML shape with
  protocol, step, parameter JSON, hazards, stop conditions, and metadata nodes.
- `ASM_MINIMAL_ADAPTER` (`asm-minimal-json`): a small JSON shape with
  `asm_minimal: "1"` and a mapped `protocol` object.

These adapters are intentionally minimal fixture mappings behind one interface.
They do **not** implement, vendor, or claim conformance to any external schema
or restricted standard text; adapters are optional and replaceable. Both
round-trip `dirgha.lab.protocol/1` documents losslessly for the supported <!-- evidence: packages/lab-protocols/tests/interchange.test.ts -->
fields and fail closed with named errors (`MALFORMED_XML`, `MALFORMED_JSON`,
`UNSUPPORTED_FORMAT_VERSION`, `INVALID_STRUCTURE`, `INVALID_PROTOCOL`).

Committed clean-room fixtures and tests live in
`packages/lab-protocols/tests/fixtures/` and
`packages/lab-protocols/tests/interchange.test.ts`.

## Reference catalog

The reference protocol catalog remains exactly 60 entries: 5 assay families ×
12 protocols (`REFERENCE_PROTOCOL_CATALOG`). The count and family split are
asserted in `packages/lab-protocols/tests/catalog.test.ts` and
`packages/lab-protocols/tests/interchange.test.ts`.

## Verification commands

```sh
npx tsc --noEmit -p tsconfig.json
npx tsc -p packages/lab-contracts/tsconfig.json --noEmit
npx tsc -p packages/lab-evidence/tsconfig.json --noEmit
npx tsc -p packages/lab-compiler/tsconfig.json --noEmit
npx tsc -p packages/lab-protocols/tsconfig.json --noEmit
npx tsc -p packages/lab-packs/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts \
  packages/lab-contracts/tests packages/lab-evidence/tests \
  packages/lab-compiler/tests packages/lab-protocols/tests \
  packages/lab-packs/tests
```

## Boundaries

Authoring validation, compilation, signed packs, and interchange mappings are
structural and offline. They do not establish scientific validity, biological
plausibility, reproducibility, calibration, sample identity, biosafety,
regulatory compliance, or experimental success. Compilation is not execution:
no instrument moves, no measurement is taken, and no approval is granted.
