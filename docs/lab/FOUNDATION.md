# Dirgha Lab foundation

This branch converges three existing Dirgha lines before new lab execution code is added:

- current integrations gateway at `9f28f03`;
- M42 Science Kit and desktop inspector;
- unified-stack module host with `effect: "physical"`.

No version bump is made on this branch.

## Frozen contracts

`packages/lab-contracts` defines:

- `dirgha.lab.protocol/1`;
- `dirgha.lab.experiment/1`;
- `dirgha.lab.observation/1`;
- `dirgha.lab.outcome/1`;
- `dirgha.lab-capability/1`.

The JSON Schemas are canonical. TypeScript validators provide fail-closed structural checks for producers and consumers.

## Robotics-to-lab mapping

| Existing Dirgha concept | Lab concept |
|---|---|
| `dirgha_sim_reset/step/observe` | `LabEnv.reset/step/observe` |
| Robot action | Instrument capability action |
| Episode trace | Protocol run trace |
| Site acceptance dossier | Workcell acceptance dossier |
| `S0ReadOnly` | Lab read |
| `S1Simulation` | Lab simulate |
| `S2HardwareOrCritical` | Lab physical action |
| Science run envelope | Signed campaign evidence |

## Safety changes

The governed CLI module runtime now computes `argumentsDigest` as SHA-256 over RFC-8785 canonical JSON of the exact tool input. The previous all-zero placeholder is removed. Policy and approval therefore bind the real command rather than a constant.

## Foundation packages

- `packages/lab-compiler`: deterministic protocol-to-capability compilation with parameter and safety validation.
- `packages/lab-sim`: sequential workcell simulation, fault injection and hash-chained event traces.
- `packages/lab-runtime`: vendor-neutral runtime contract and deterministic mock runtime with approval gating and audit.
- Shared compiled-protocol and workcell contracts live in `packages/lab-contracts`.

The offline lab gate is `npm run test:lab`; the type gate is `npm run typecheck:lab`.

## Evidence and physical policy

- `packages/lab-evidence`: append-only campaign manifests, hash-chained events, artifact sealing, Ed25519-default receipts (legacy HMAC and explicit development-only unsigned opt-in), offline trust store with key rotation/revocation and offline verification.
- `src/modules/lab`: fail-closed physical-action policy, stop/estop priority, outcome evidence and campaign-bundle verification.
- The lab module is opt-in through `DIRGHA_LAB_MODULE=1`; it is never registered by default.

## Drivers and shadow workcell

- `packages/lab-drivers`: guarded HTTP transport and Opentrons Flex/OT-2 adapter. Shadow mode is the default and never sends actuation requests; supervised mode supports only safety stop.
- `packages/lab-ops`: calibration store, resource scheduler, inventory and workcell readiness registry.
- `packages/lab-shadow`: compile → simulate → readiness → reserve → evidence → release, with no call to any driver execute path.

## Supervised assay

- `packages/lab-assay`: thermostability aggregation, replicate CV, controls, sample identity and QC.
- Simulated liquid-handler and plate-reader drivers with deterministic observations.
- `packages/lab-supervised`: approval-gated execution, inventory/scheduler reservations, evidence sealing and assay output. Physical actions require supervised drivers.

## Closed-loop campaigns

- `packages/lab-optimize`: seeded random, deterministic grid and kernel-UCB policies.
- `packages/lab-bench`: deterministic objectives, policy comparison, cost/experiment-to-target metrics and reproducibility checks.
- `packages/lab-campaign`: budgeted propose → execute → record → optimize orchestration with signed evidence and reproducibility manifests.

## Public surface

- `packages/lab-sdk`: high-level TypeScript API, JSON-only CLI for init, check, compile, simulate, shadow, supervise, assay, campaign and verify, and the offline `dirgha-lab-verify` CLI for evidence, fleet and signed audit exports.
- `dirgha lab` / `dirgha wetlab`: root CLI entry point backed by the SDK.
- `examples/lab-workcell`: complete offline reference pack with workcell, protocol, requests, samples, campaign and integration tests.
- `docs/lab/QUICKSTART.md`: install, build, run, verify and deployment guidance.
- `dirgha-science research`: the deep-research verb. `dirgha science` prefers an
  installed `dirgha_science` engine and falls back to the vendored snapshot at
  `f4d7a9a0`, which carries the verb but predates the signed receipt, retraction
  awareness, convergence block and metering. Flags, exit codes and verification
  rules are the `research-with-citations` built-in skill.

## Driver conformance

- `packages/lab-conformance`: reusable fail-closed driver suite with deterministic JSON reports.
- Shared driver read/execute result validators in `lab-contracts`.
- `dirgha lab conformance` for built-in simulated liquid-handler and plate-reader vectors.
- Physical execution on real instruments requires explicit opt-in and an approval reference.
- `docs/lab/DRIVER-CONFORMANCE.md`: vendor integration contract, safety rules and contribution gate.

## Ecosystem contribution path

- `packages/lab-packs`: protocol-pack manifests, deterministic review reports and local submission bundles.
- Driver certification records and registry verification in `packages/lab-conformance`.
- SDK/CLI commands for pack review/bundle, driver certification and registry verification.
- Reference protocol pack and contribution documentation.
- All submission and certification operations are local; external review and publication remain human-gated.

## Multi-assay workcell and fleet operations

- `packages/lab-protocols`: versioned protocol catalog with 16 protocols across five assay families, capability requirements and compile checks.
- `packages/lab-fleet`: fleet registry, health aggregation, calibration expiry sweep, sealed local releases and rollback planning.
- Second workcell image with a different instrument mix, executing shadow, supervised and scheduling paths through the same compiler and offline drivers.
- `lab schedule`: deterministic per-instrument reservations with explicit conflict reporting.
- SDK/CLI protocol listing and fleet health, calibration, seal, verify and rollback commands.
<!-- evidence: packages/lab-fleet/tests/fleet.test.ts -->
- Fleet release signing uses Ed25519 by default (trust store/key rotation supported; legacy HMAC only with explicit opt-in). Keys come from local files, flags or environment variables; no key is stored in the repository.

## One-command demo

- `lab demo <dir>`: runs init, load, compile, simulate, shadow, evidence verification, supervised assay, optimization campaign, driver conformance and scheduling.
- Emits a deterministic `dirgha.lab.demo/1` report with per-stage status and an overall result.
- Refuses to overwrite an existing demo directory.

## Release hardening

- Protocol library expanded to 60 protocols, exactly 12 per assay family.
- Deterministic CycloneDX 1.5 Lab SBOM (`npm run lab:sbom`) with a package-set gate (`npm run lab:sbom:check`).
- Fleet update state with atomic save/load, signed local apply, fail-closed rollback and backup restore.
- Crash-safety and disaster-recovery tests prove a failed apply leaves prior state bytes unchanged.
- `fleet apply` and `fleet restore` CLI commands. OTA to real hardware and network transport remain human-gated.

## Extraction tooling

- `scripts/lab-extract.mjs`: stages a standalone copy of a Lab package in a temp directory, rewrites relative imports, and typechecks it.
- `--with-dependencies` links sibling packages; without it, internal dependencies are reported as externals.
- Refuses unknown packages and output paths inside or containing the repository.
- Creating or pushing standalone repositories remains human-gated.

## Release candidate

- `docs/lab/RELEASE-CANDIDATE.md`: acceptance matrix, version policy, known limitations and checklist.
- `docs/lab/MIGRATION.md`: additive-change and upgrade notes.
- `docs/lab/OPERATIONS-RUNBOOK.md`: install, upgrade, keys, evidence, update/rollback, incident response and troubleshooting.
- No version bump, tag, push or publish was performed.

## Non-goals

This foundation does not add hardware adapters, actuation, network calls, lab scheduling, or autonomous campaigns. Those belong to later waves and must pass the frozen contracts first.
