# Lab SDK public surface

The Lab SDK (`packages/lab-sdk`) is the stable TypeScript entry point for the
Lab suite. Its public surface is `packages/lab-sdk/src/index.ts`; the emitted
declarations under `packages/lab-sdk/dist/` are committed so consumers and the
surface check can be audited without a build.

## Stability policy

- Names listed in `packages/lab-sdk/tests/surface.test.ts` are the pinned key
  APIs. They stay exported under those names.
- Removing or renaming an export requires a deprecation note here and in
  `CHANGELOG.md` first.
- New exports are appended to the "Stable surface re-exports" block in
  `src/index.ts`, grouped by source package.

## Key APIs by package

| Package | Stable entry points |
|---|---|
| `lab-sim` | `WorkcellSimulator`, `simulateCompiledProtocol`, `verifyEventTrace`, `canonicalJson`, `SIMULATION_FAULT_TYPES`, simulation types |
| `lab-ops` | `CalibrationStore`, `InventoryStore`, `ResourceScheduler`, `WorkcellRegistry`, audit export/verify, RBAC helpers, tenancy validators |
| `lab-fleet` | registry/health/calibration, `sealFleetRelease`, `verifyFleetRelease`, `applyFleetRelease`, `rollbackFleetRelease`, update channel/agent schemas |
| `lab-campaign` | `runCampaign`, `CampaignInput`, `CampaignInstrument`, `CampaignRunResult` |
| `lab-console` | `classifySchema`, `parseCliArgs`, `runConsoleCli` (alias of `main`), scan limits and inventory types |
| `lab-sdk` | `LocalArtifactStore`, ELN record model, standards-shaped import adapters, schema constants |

## Local artifact store

`LocalArtifactStore` is a typed client for a local, content-addressed artifact
directory:

```
<root>/index.json        dirgha.lab.artifact-index/1, sorted by artifact_id
<root>/objects/<sha256>   raw bytes
```

```ts
import { LocalArtifactStore } from "@dirgha/lab-sdk";

const store = new LocalArtifactStore("./artifacts");
const artifact = await store.put({ kind: "protocol", media_type: "application/json", data: json });
const { data } = await store.get(artifact.artifact_id); // re-hashes before returning
const verification = await store.verify(); // { ok, checked, schema_version, errors }
```

`put` is idempotent for identical bytes, `get` fails closed when the stored
bytes no longer match the recorded `sha256`/`bytes`, and `verify` audits every
indexed artifact. Pass a fixed `created_at` for reproducible stores. The store
never opens a network connection.

## ELN record model

`createElnRecord`, `appendElnEntry`, `sealElnRecord` and `exportElnRecord`
implement a versioned local record (`dirgha.lab.eln-record/1`) with
append-only entries and a canonical SHA-256 seal (`dirgha.lab.eln-seal/1`).
This is a local record model only: it is not a `.eln`/RO-Crate export and makes
no ELN interoperability or regulatory claim.

## Surface check

```bash
npm run lab:surface
```

`scripts/lab-sdk-surface.mjs` extracts the exports of the source entry and of
the committed declaration entry with the TypeScript checker, compares them,
generates a consumer that references every declared export, and compiles it
with `tsc --noEmit`. It prints one JSON report and exits non-zero on drift or a
compile error. `--entry`, `--declarations`, `--out` and `--no-compile` exist for
fixtures; scratch output goes to `sbom/sdk-surface/` (gitignored).

The test suite covers the pinned key APIs (`packages/lab-sdk/tests/surface.test.ts`)
and the extraction check (`scripts/__tests__/lab-sdk-surface.test.mjs`).
