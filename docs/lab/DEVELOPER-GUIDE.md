# Dirgha Lab developer guide

<!-- evidence: scripts/__tests__/lab-sdk-surface.test.mjs -->

This guide is the entry point for working on the Dirgha Lab foundation: the
offline contracts, compiler, simulator, drivers, operations stores, evidence,
SDK and CLI that live under `packages/lab-*`.

The guiding rule is **offline by default, fail closed**. Nothing in the lab
packages contacts instruments or the network unless an injected transport
explicitly does, and physical execution stays behind approval and a separately
reviewed runtime.

## Repository layout

| Path | What lives there |
| --- | --- |
| `packages/lab-contracts/` | Frozen TypeScript contracts and structural validators; `schemas/` holds the canonical JSON Schemas. |
| `packages/lab-*/` | The other Lab packages listed in the package map below. |
| `docs/lab/` | Lab documentation (this guide, tutorials, references, error catalog). |
| `examples/lab-workcell/` | Complete offline reference pack: workcell, protocol, shadow/supervised/campaign requests, integration tests. |
| `examples/lab-workcell-second/` | Second workcell image with a different instrument mix and a scheduling plan. |
| `examples/lab-protocol-pack/` | Reference `dirgha.lab.protocol-pack/1` manifest. |
| `examples/lab-driver-template/` | Copyable minimal `LabDriver` package with tests and conformance coverage. |
| `src/modules/lab/` | Fail-closed physical-action policy, stop/estop priority and lab module wiring. Opt-in with `DIRGHA_LAB_MODULE=1`. |
| `bin/dirgha.mjs` | CLI entry point; `dirgha lab ...` is backed by `packages/lab-sdk`. |

## Package map

| Package | Responsibility |
| --- | --- |
| `@dirgha/lab-contracts` | Versioned protocol, experiment, observation, outcome, capability, compiler, runtime, evidence, driver, assay and campaign contracts plus validators. |
| `@dirgha/lab-compiler` | Deterministic protocol-to-capability compilation with parameter and safety checks. |
| `@dirgha/lab-sim` | Sequential workcell simulation, deterministic workcell twin (plate maps, volumes, timing, temperature, injected clock/RNG, fault matrix, trace replay) and hash-chained event traces. See [TWIN.md](TWIN.md). |
| `@dirgha/lab-runtime` | Vendor-neutral runtime contract and deterministic mock runtime with approval gating and audit. |
| `@dirgha/lab-evidence` | Append-only campaign manifests, hash-chained events, artifact sealing, Ed25519-default offline verification, trust store/key rotation and explicit development-only unsigned opt-in. |
| `@dirgha/lab-drivers` | Guarded JSON HTTP transport, Opentrons adapter and deterministic simulated drivers. |
| `@dirgha/lab-ops` | Calibration store, resource scheduler, inventory, workcell registry, tenancy, RBAC, entitlements and audit export. |
| `@dirgha/lab-shadow` | Shadow-mode workcell runner: compile, simulate, readiness, reserve, seal evidence, release, no actuation. |
| `@dirgha/lab-assay` | Thermostability aggregation, replicate CV, controls, sample identity and QC. |
| `@dirgha/lab-supervised` | Approval-gated supervised assay execution with inventory, scheduling, evidence and QC. |
| `@dirgha/lab-optimize` | Seeded random, deterministic grid and kernel-UCB optimization policies. |
| `@dirgha/lab-bench` | Deterministic offline benchmarks, policy comparison and reproducibility verification. |
| `@dirgha/lab-campaign` | Budgeted propose → execute → record → optimize orchestration with signed evidence and reproducibility manifests. |
| `@dirgha/lab-conformance` | Reusable fail-closed driver conformance suite, certification records and driver registries. |
| `@dirgha/lab-packs` | Protocol-pack manifests, deterministic review reports and local submission bundles. |
| `@dirgha/lab-eln` | Versioned ELN/LIMS records, approval states, e-signature ceremony, sample custody, audit export/verify and `.eln`/RO-Crate export. Supports controls; not validated/GxP. |
| `@dirgha/lab-protocols` | Versioned protocol catalog, capability requirements and workcell compilation. |
| `@dirgha/lab-fleet` | Fleet registry, health aggregation, calibration sweeps, sealed releases, rollback planning and update state. |
| `@dirgha/lab-sdk` | High-level TypeScript API and JSON-only CLI over the packages above. |
| `@dirgha/lab-console` | Dependency-free, loopback-only, read-only operations console for Lab JSON artifacts. |

Dependency direction is one way: contracts → compiler/sim/runtime/evidence/
drivers/ops → higher-level packages → SDK. Do not make a lower-level package
import the SDK.

## Build and test

Install once (network operation):

```bash
npm ci
```

The Lab SDK must be built before the CLI can use it:

```bash
npm run build:lab-sdk
npm run build
```

Type and test gates:

```bash
npm run typecheck:lab          # tsc --noEmit for every lab package
npm run test:lab              # vitest for every lab package's tests
npm run test                  # full offline suite (lab + src + bin)
npm run test:conformance       # receipt conformance
npm run test:pack             # package smoke test
npm run lab:sbom              # deterministic CycloneDX Lab SBOM
npm run lab:sbom:check        # SBOM package-set gate
```

Work on one package at a time while iterating:

```bash
npx tsc -p packages/lab-conformance/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-conformance/tests
```

The same pattern applies to examples:

```bash
npx tsc -p examples/lab-driver-template/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts examples/lab-driver-template
```

CLI checks:

```bash
node bin/dirgha.mjs lab --help
node bin/dirgha.mjs lab demo ./demo-workcell
```

`vitest.offline.config.ts` excludes `*.e2e.test.ts`, runs files serially and
redirects `HOME` to a temporary directory. Tests must be deterministic and must
not require network, credentials, hardware or a developer's real home
directory.

## Contribution flow

1. **Choose a package and state the contract.** Read the package's `src/`,
   `tests/` and the relevant `docs/lab/` page. Frozen schema identifiers
   (`dirgha.lab.protocol/1`, `dirgha.lab.driver-conformance/1`, ...) do not change
   in place; add a new version instead.
2. **Branch locally.** Keep generated output, `out/` directories, build
   artifacts and secrets out of the change.
3. **Implement fail-closed behavior.** Validate at the trust boundary, return
   typed errors (`LabOpsError`, `FleetError`, ...) rather than arbitrary
   strings, and keep simulation/execution boundaries explicit.
4. **Add tests.** Cover the happy path, refusal paths and determinism.
   Prefer a fixed clock and synthetic samples over sleeping or randomness.
5. **Run the narrow gates** (typecheck + tests for the touched package), then
   `npm run typecheck:lab` and `npm run test:lab` before review.
6. **Update docs and evidence.** A behavior change updates the matching
   `docs/lab/` page. New error codes go in [ERROR-CATALOG.md](ERROR-CATALOG.md).
7. **Review.** Changes are reviewed before merge. Publication, upload,
   registry submission and hardware enablement are separate human-gated
   actions; a local artifact never authorizes them.

Coding style: TypeScript ESM, `nodenext` resolution, `.js` extensions on
relative imports, strict types, no new runtime dependencies without review,
and comments that explain *why*, not *what*.

## Evidence requirements

Store evidence next to the change or in the approved artifact store. Evidence
must be deterministic: identical inputs produce byte-identical JSON.

| Change | Required evidence |
| --- | --- |
| New or changed driver | A JSON conformance report (`runDriverConformance`), the conformance vectors, and calibration/health/stop semantics in the driver README. |
| Certified driver | A `dirgha.lab.driver-certification/1` record from `certifyDriverReport`, plus a verified `dirgha.lab.driver-registry/1`. |
| New protocol | `validateProtocol` output, a compile against the target workcell, and a simulation result. |
| New protocol pack | `reviewProtocolPack` report and the `dirgha.lab.protocol-pack-submission/1` bundle. |
| New catalog entry | Offline tests for the entry and filters; compile against a fixture built from its own capabilities. |
| Runtime or evidence change | A hash-chain verification result and a tamper/refusal test. |
| Fleet release | A sealed release verification and a rollback plan. |
| Any package | The narrow `tsc --noEmit` and `vitest` output for the touched paths. |

Rules for evidence:

- no credentials, API keys, tokens, patient data, personal data or confidential company data;
- no machine-specific absolute paths, timestamps or random identifiers in deterministic artifacts;
- record schema IDs, canonical hashes and check IDs, not just a green checkmark;
- a passing automated check is a contract result, never a claim of scientific validity, safety or certification.

## Where to read next

| Document | Use it for |
| --- | --- |
| [TWIN.md](TWIN.md) | Deterministic workcell twin: plate maps, volumes, timing/temperature, injected clock/RNG, fault matrix and trace replay. |
| [QUICKSTART.md](QUICKSTART.md) | Install, build, run the reference pack, verify evidence, deployment notes. |
| [FOUNDATION.md](FOUNDATION.md) | Branch history: what each wave added and the non-goals. |
| [TUTORIAL-DRIVER-AUTHOR.md](TUTORIAL-DRIVER-AUTHOR.md) | Write a driver, run conformance, certify it and register it. |
| [TUTORIAL-PROTOCOL-AUTHOR.md](TUTORIAL-PROTOCOL-AUTHOR.md) | Write a protocol, compile/simulate/shadow it and bundle a protocol pack. |
| [DRIVER-CONFORMANCE.md](DRIVER-CONFORMANCE.md) | Conformance checks, report contract, safety rules, certification and registries. |
| [PROTOCOL-LIBRARY.md](PROTOCOL-LIBRARY.md) | Catalog schema, assay families, filters, compilation and contribution rules. |
| [PROTOCOL-PACKS.md](PROTOCOL-PACKS.md) | Pack manifest schema, review reports, submission bundles and licensing boundaries. |
| [FLEET-OPERATIONS.md](FLEET-OPERATIONS.md) | Fleet registry, health, calibration, sealed releases, rollback and update state. |
| [OPERATIONS-CONSOLE.md](OPERATIONS-CONSOLE.md) | Running the read-only operations console. |
| [ERROR-CATALOG.md](ERROR-CATALOG.md) | Every stable error code, its source package, meaning and remedy. |
