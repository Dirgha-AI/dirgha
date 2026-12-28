# Protocol library

<!-- evidence: packages/lab-packs/tests/protocol-packs.test.ts -->

`@dirgha/lab-protocols` is a versioned, offline catalog of assay protocols. It
pairs each frozen `dirgha.lab.protocol/1` contract with an assay family, the
workcell capabilities the protocol needs, and a human-readable summary. The
catalog is data plus deterministic lookup and compilation helpers; it performs
no I/O, network access, or instrument execution.

An entry is identified by its `catalog_id`. A protocol is identified by
`(protocol_id, version)`, and both identities are unique within a catalog.

## Assay families

| Family | What it covers | Typical capability refs |
|---|---|---|
| `thermostability` | Thermal melts, thermal shift, DSF and CD readouts. | `simulated-thermocycler:heat`, `simulated-thermocycler:cool`, `simulated-thermocycler:hold`, `simulated-plate-reader:measure_tm`, `simulated-spectropolarimeter:measure_ellipticity`, `simulated-liquid-handler:dispense` |
| `fluorescence` | Intensity, spectrum scans, and quenching kinetics. | `simulated-plate-reader:measure_fluorescence`, `simulated-liquid-handler:dispense`, `simulated-liquid-handler:transfer`, `simulated-incubator:incubate` |
| `absorbance` | Colorimetric assays, ELISA, and kinetic growth. | `simulated-plate-reader:measure_absorbance`, `simulated-liquid-handler:dispense`, `simulated-liquid-handler:transfer`, `simulated-incubator:incubate` |
| `amplification` | qPCR-style amplification and readouts. | `simulated-thermocycler:amplify`, `simulated-plate-reader:measure_amplification`, `simulated-liquid-handler:dispense`, `simulated-liquid-handler:transfer` |
| `crystallization` | Vapor-diffusion and sitting-drop screening, seeding. | `simulated-liquid-handler:dispense`, `simulated-incubator:incubate`, `simulated-imaging-station:image_drop`, `simulated-centrifuge:spin` |

The reference catalog (`REFERENCE_PROTOCOL_CATALOG`) contains 60 entries,
exactly 12 per assay family, including multiple versions of several protocols
such as `thermo-dsf-reference` (`1.0.0` and `1.1.0`), `thermo-cd-melt`
(`1.0.0` and `1.1.0`), and `xtal-seeding-optimization` (`0.1.0` and `1.0.0`).
All steps are simulated actions with synthetic sample identifiers.

## Entry and catalog schema

```ts
interface ProtocolCatalogEntry {
  catalog_id: string;
  family: AssayFamily;
  protocol: LabProtocol;
  required_capabilities: readonly string[];
  summary: string;
}

interface ProtocolCatalog {
  schema: "dirgha.lab.protocol-catalog/1";
  catalog_id: string;
  version: string;
  entries: readonly ProtocolCatalogEntry[];
}
```

`required_capabilities` uses the `instrument_id:action` form, for example
`simulated-thermocycler:amplify`. In the reference entries the list is derived
from the protocol steps, so it is exactly the set of capabilities the steps use.

## API

```ts
import {
  REFERENCE_PROTOCOL_CATALOG,
  compileProtocolEntry,
  createProtocolCatalog,
  getProtocol,
  listProtocols,
} from "@dirgha/lab-protocols";

const catalog = createProtocolCatalog(entries, {
  catalog_id: "my-lab-protocols",
  version: "1.0.0",
});

const qpcr = listProtocols(catalog, { family: "amplification" });
const byCapability = listProtocols(catalog, { capability: "simulated-thermocycler:amplify" });
const entry = getProtocol(catalog, "qpcr-sybr-reference", "1.0.0");
const result = compileProtocolEntry(entry, workcell);
```

### `createProtocolCatalog(entries, options?)`

Validates every entry and returns a catalog with schema
`dirgha.lab.protocol-catalog/1`. Defaults are `catalog_id:
"dirgha-reference-protocols"` and `version: "1.0.0"`.

Each entry must be an object with a non-empty `catalog_id`, a known `family`, a
non-empty `summary`, a non-empty `required_capabilities` array of unique
`instrument_id:action` strings, and a `protocol` that passes
`validateProtocol`. Duplicate `catalog_id` values and duplicate
`(protocol_id, version)` pairs are refused.

### `listProtocols(catalog, filter?)`

Returns serializable summaries (`catalog_id`, `family`, `protocol_id`,
`version`, `name`, `summary`, `required_capabilities`) sorted by family, then
protocol id, then dotted version (numeric segments), then catalog id. Sorting is
locale-independent, so the same entries always produce the same order
regardless of insertion order. `family` and `capability` filters match exactly
and can be combined.

### `getProtocol(catalog, protocol_id, version?)`

Returns the matching entry. Without a version it returns the highest version
(numeric dotted comparison), so `getProtocol(catalog, "thermo-dsf-reference")`
returns `1.1.0` when both `1.0.0` and `1.1.0` exist.

### `compileProtocolEntry(entry, workcell)`

Checks that the workcell provides every declared `required_capabilities`
reference, then runs the deterministic `compileProtocol`. It returns a
`CompilationResult` (`ok`, `protocol`, `errors`, `warnings`); missing
capabilities produce `MISSING_CAPABILITY` errors and `ok: false`. It never
throws for malformed protocol or workcell input.

### Typed errors

`ProtocolCatalogError` carries a stable `code`:

| Code | Meaning |
|---|---|
| `UNKNOWN_PROTOCOL` | `getProtocol` found no entry for the id and optional version. |
| `DUPLICATE_PROTOCOL` | Two entries share a `catalog_id` or a `(protocol_id, version)` identity. |
| `INVALID_MANIFEST` | An entry is malformed or its protocol fails `validateProtocol`. `errors` holds indexed diagnostics. |

Messages are not stable; codes and diagnostics are.

## Capability requirements

- A capability reference is exactly `instrument_id:action` with one colon and
  non-empty sides. `parseCapabilityRef` returns `null` for anything else.
- A workcell provides a capability when it has an instrument with that
  `instrument_id` and an action with that `name`.
- Steps must name their instrument when a workcell could otherwise expose the
  same action on more than one instrument; the compiler rejects ambiguity.
- Physical actions must be declared with at least `moderate` risk and should be
  irreversible; read actions should be `low` risk and reversible.
- `buildWorkcellFixture(requiredCapabilities)` lives in the package tests, not
  in `src`. It constructs a valid simulated `LabWorkcell` for a capability list
  and is for offline tests only.

## Contribution rules

1. Add an entry to exactly one family and keep the family taxonomy closed
   unless the type union and this document change together.
2. Keep `protocol_id` stable across versions. Any behavioral change needs a new
   `version`; never reuse an existing `(protocol_id, version)` identity.
3. Use a unique, descriptive `catalog_id` such as `family-slug-version`.
4. The protocol must pass `validateProtocol`, must compile against a fixture
   built from its own `required_capabilities`, and must not list a capability
   that no step uses.
5. Steps must stay simulated and offline: no hardware addresses, credentials,
   network calls, or real sample data. `provenance` is `simulated` throughout.
6. The summary should state the assay and readout in one sentence. Do not make
   clinical, diagnostic, or efficacy claims.
7. Add offline tests for new entries, filters, and any new capability shape.
   Run `npx tsc -p packages/lab-protocols/tsconfig.json --noEmit` and
   `npx vitest run --config vitest.offline.config.ts packages/lab-protocols/tests`.
8. Do not rename or remove a published `catalog_id`; deprecate it in a new
   catalog version instead.

## Authoring v2 and interchange

For typed authoring documents with units, preconditions, stop conditions,
deterministic compile v2 plans, and the optional minimal AnIML/ASM-style
interchange adapters, see [`PROTOCOLS.md`](PROTOCOLS.md).

## Boundary: compiling is not scientific validation

Catalog validation is structural: it checks the frozen protocol contract,
identity uniqueness, capability string shape, and workcell compilation. A
passing compile only means the protocol's steps resolve to declared simulated
capabilities with well-formed parameters.

It does **not** establish scientific validity, biological plausibility,
reproducibility, statistical power, calibration, sample identity, licence or
regulatory compliance, biosafety, or experimental success. It is not execution:
no instrument moves, no measurement is taken, and no approval is granted.
Reference protocols are synthetic examples, not validated laboratory
procedures. Real work remains subject to domain-expert review, instrument
calibration, biosafety assessment, human approval, and the runtime, supervised
execution, and evidence boundaries.
