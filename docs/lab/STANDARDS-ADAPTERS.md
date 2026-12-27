# Standards-shaped import adapters

<!-- evidence: packages/lab-sdk/tests/standards.test.ts -->

The adapters in `packages/lab-sdk/src/standards/` read JSON fixtures *shaped
like* common lab-automation data standards and map them into the canonical
Dirgha Lab protocol model (`dirgha.lab.protocol/1` from `lab-contracts`).

## Honesty boundary

- Fixtures only. Nothing here speaks gRPC/HTTP2, opens a socket, browses an
  address space, reads a file from an instrument or actuates hardware.
- No conformance is claimed or tested. Every result records
  `conformance: "not-claimed"` and the protocol metadata carries
  `import.conformance: "not-claimed"`.
- Mapping is structural: identifiers become step ids/actions and parameter
  values are preserved with their units where the fixture provides them.
- Invalid input fails closed: `ok: false`, `protocol: null`, non-empty errors.

## Formats

| Adapter | Fixture shape | Canonical mapping |
|---|---|---|
| `importSila2Fixture` | `feature.identifier`, `commands[].parameters[]`, `properties[]` | one step per command (action = slugged command id, instrument = feature id) and one read step per property |
| `importOpcUaFixture` | `endpoint_name`, `variables[]` (`node_id`, `browse_name`, `data_type`, `engineering_unit`, `value`), `methods[]` | one read step per variable (`node_id`, `value`, unit) and one step per method with its input arguments |
| `importLadsFixture` | `header` (`document_id`, `title`, `instrument`), `samples[]`, `measurements[]` | one step per measurement (action = slugged technique, measurement fields as parameters) |

Step ids are slugged and de-duplicated deterministically (`_2`, `_3`, ...).
Repeated imports of the same fixture are byte-identical.

## Versioning

Each result records the source format and a `format_version` string
(`sila2-shaped`/`1.0`, `opc-ua-shaped`/`1.04`, `lads-shaped`/`1.0`) and the
import envelope schema `dirgha.lab.standards-import/1`. The envelope is
metadata only; the protocol itself keeps its own `dirgha.lab.protocol/1`
version.

## Fixtures and tests

Fixtures live in `packages/lab-sdk/fixtures/standards/` (one valid and one
invalid sample per format). Tests:

```bash
npx vitest run --config vitest.offline.config.ts packages/lab-sdk/tests/standards.test.ts
```

They assert a valid canonical protocol for each fixture, duplicate-free step
ids, determinism, the not-claimed marker, and fail-closed parsing of the
invalid fixtures. No network or hardware is involved.
