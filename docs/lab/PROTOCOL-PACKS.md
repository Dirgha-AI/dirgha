# Protocol packs

A protocol pack is a portable, offline JSON manifest containing one or more
embedded Dirgha Lab protocols. It separates distribution and deterministic
review from scientific approval, licensing decisions, and execution permission.

The canonical example is
[`examples/lab-protocol-pack/protocol-pack.json`](../../examples/lab-protocol-pack/protocol-pack.json).
Its embedded protocol is the simulated reference thermostability assay.

## Manifest schema

`@dirgha/lab-packs` accepts schema `dirgha.lab.protocol-pack/1`.

| Field | Type | Rules |
|---|---|---|
| `schema` | string | Exactly `dirgha.lab.protocol-pack/1`; unknown versions are rejected. |
| `pack_id` | string | Non-empty pack identifier. |
| `version` | string | Non-empty pack version. |
| `name` | string | Non-empty display name. |
| `description` | string | Non-empty description. |
| `license` | string | Non-empty SPDX-style licence expression or identifier. Presence is checked, not legal validity. |
| `authors` | string[] | Non-empty array of non-empty author strings. |
| `protocols` | `LabProtocol[]` | Non-empty array of embedded `dirgha.lab.protocol/1` objects. Every protocol must pass `validateProtocol`. |
| `metadata` | object | Optional pack metadata. |

Every `(protocol_id, version)` pair must be unique within the pack. The same
`protocol_id` may appear at different versions.

Example:

```json
{
  "schema": "dirgha.lab.protocol-pack/1",
  "pack_id": "reference-thermostability",
  "version": "1.0.0",
  "name": "Reference thermostability protocol pack",
  "description": "Offline reference protocol pack.",
  "license": "Apache-2.0",
  "authors": ["Dirgha Lab"],
  "protocols": [],
  "metadata": { "safety_boundary": "simulation-only" }
}
```

The `protocols` array above is shown empty only to keep the schema example
short; valid manifests must contain at least one complete protocol.

## API

### Validation and loading

```ts
import {
  loadProtocolPack,
  validateProtocolPackManifest,
} from "@dirgha/lab-packs";

const errors = validateProtocolPackManifest(unknownValue); // string[]
const manifest = loadProtocolPack("examples/lab-protocol-pack/protocol-pack.json");
```

`loadProtocolPack` reads local UTF-8 JSON and validates it before returning. It
throws `ProtocolPackLoadError` with a stable `code`:

- `FILE_NOT_FOUND`: the path does not exist.
- `READ_FAILED`: the path cannot be read as a file.
- `MALFORMED_JSON`: JSON parsing failed.
- `INVALID_MANIFEST`: structural or embedded-protocol validation failed;
  indexed diagnostics are available in `errors`.

The loader performs no network access.

### Deterministic review

```ts
const report = reviewProtocolPack(manifest, {
  workcells: [referenceWorkcell],
});
```

The report schema is `dirgha.lab.protocol-pack-review/1` and contains:

- `pack`: `pack_id` and `version` identity;
- `manifest_sha256`: SHA-256 of canonical JSON (recursively sorted object keys,
  unchanged array order, UTF-8);
- `passed`: true exactly when no check failed;
- `summary`: `total`, `passed`, `failed`, and `skipped` counts;
- `checks`: stable `id`, `status`, and human-readable `details`.

Check ids are `manifest.structure`, `protocol.<index>.contract`,
`compile.<protocol-index>.<workcell-index>`, and `workcells.compile` when
compilation is skipped. Protocol and workcell indexes follow manifest and input
array order. Object key insertion order does not affect the report or hash.

Without `workcells`, review checks structure and protocol contracts only and
marks compilation skipped. With workcells, every protocol is compiled against
every workcell. Any compiler error fails the corresponding check and the report.
An empty workcell array is also skipped, not treated as a pass for compilation.

`validateProtocolPackReview` checks report shape, unique check ids, counts, and
consistency between `passed` and failed checks.

### Local submission bundle

```ts
const bundle = createProtocolPackSubmission(manifest, {
  workcells: [referenceWorkcell],
});
```

The deterministic bundle schema is
`dirgha.lab.protocol-pack-submission/1`:

```ts
{
  schema: "dirgha.lab.protocol-pack-submission/1",
  manifest,
  manifest_sha256,
  review,
  status: "ready-for-review" | "rejected"
}
```

`ready-for-review` means the review passed; `rejected` means at least one check
failed. Bundle creation is entirely local and never uploads, registers, or
externally submits the pack. `validateProtocolPackSubmission` verifies bundle
shape, canonical manifest hash, identity consistency, review consistency, and
status/review agreement.

## CLI integration expectations

CLI and SDK integrations should use the package APIs rather than duplicating
manifest rules. A command may accept a local manifest path and optional workcell
paths, then emit the review or bundle as JSON with a stable schema. Integrations
must:

1. Surface typed loader error codes and indexed validation diagnostics.
2. Preserve canonical hashes and deterministic check ids in stored evidence.
3. State explicitly when compilation was skipped because no workcells were
   supplied.
4. Keep `ready-for-review` distinct from approved, accepted, or published.
5. Avoid timestamps, random identifiers, machine paths, and network responses in
   the review or bundle so identical inputs produce identical outputs.
6. Require a separate explicit action and approval before any external upload,
   registration, or publication. This package does not implement that action.

## Signed, versioned packs

Signed envelopes (`dirgha.lab.protocol-pack-signed/1`) bind the canonical
manifest hash and version metadata with Ed25519. See
[`PROTOCOLS.md`](PROTOCOLS.md) for `signProtocolPack`,
`verifySignedProtocolPack`, and fail-closed tamper diagnostics.

## Licensing, review, and safety boundaries

A passing automated review establishes only that the manifest is structurally
valid, its protocols satisfy the frozen Lab protocol contract, identities are
unique, and any requested workcell compilations succeed. It does **not**
establish scientific validity, reproducibility, experimental success, licence
compatibility, provenance, security, or safety.

Pack authors are responsible for accurate licensing and authorship metadata.
Consumers must review licence terms and third-party notices before
redistribution or use. The non-empty licence field is not legal advice or a
licence grant.

Compilation is not execution. It does not connect to instruments or verify
calibration, sample identity, approvals, stop conditions, or physical safety.
Real work remains subject to the runtime, supervised execution, evidence, and
human-approval boundaries. The reference pack is simulated synthetic data and
must not be used as a validated laboratory protocol.
