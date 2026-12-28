# Dirgha Lab quickstart

<!-- evidence: examples/lab-workcell/reference-pack.test.ts -->

This guide runs the offline reference pack in `examples/lab-workcell` through the `dirgha lab` CLI and Lab SDK. It requires Node.js 22 or newer and npm. The runs require no laboratory hardware, model provider, service, or credentials.

The CLI is backed by `packages/lab-sdk`. Build that package before using `node bin/dirgha.mjs lab ...`; the launcher fails with a clear error if the SDK is not built.

## 1. Clone and install

Replace the URL and branch with the reviewed repository location you are authorized to use.

```bash
git clone <DIRGHA_REPOSITORY_URL> dirgha-lab
cd dirgha-lab
git checkout <REVIEWED_LAB_BRANCH>
npm ci
```

`npm ci` is an install-time network operation. The reference runs themselves are offline.

## 2. Build and test

Build the Lab SDK first, then the CLI:

```bash
npm run build:lab-sdk
npm run build
npm run typecheck:lab
npm run test:lab
npx vitest run --config vitest.offline.config.ts examples/lab-workcell/reference-pack.test.ts
```

The last command validates all six JSON documents, checks that request embeddings match the standalone workcell/protocol/samples, and runs shadow, supervised, and campaign workflows through the SDK.

## 3. Validate and compile

```bash
node bin/dirgha.mjs lab check examples/lab-workcell/workcell.json examples/lab-workcell/protocol.json
node bin/dirgha.mjs lab compile examples/lab-workcell/workcell.json examples/lab-workcell/protocol.json
node bin/dirgha.mjs lab simulate examples/lab-workcell/workcell.json examples/lab-workcell/protocol.json
```

Expected: four compiled actions and a succeeded simulation lasting 4 simulated seconds. After the package is linked globally, `dirgha lab ...` is equivalent to `node bin/dirgha.mjs lab ...`.

## 4. Run shadow mode and save output

The CLI writes one JSON value to stdout. Save the complete report, then extract its embedded evidence bundle:

```bash
mkdir -p examples/lab-workcell/out/shadow
node bin/dirgha.mjs lab shadow examples/lab-workcell/shadow-request.json > examples/lab-workcell/out/shadow/result.json
node --input-type=module -e "import fs from 'node:fs'; const r=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(!r.ok) process.exit(1); fs.writeFileSync(process.argv[2],JSON.stringify(r.evidence,null,2)+'\n');" examples/lab-workcell/out/shadow/result.json examples/lab-workcell/out/shadow/evidence.json
```

Expected: four successful simulated actions, no observations, and `verification.trust: "unsigned-dev"` (the reference request explicitly opts into development-only unsigned evidence; the library default is Ed25519 and requires a signing key). Shadow mode must not call a driver's `execute` method.

## 5. Run supervised simulation through the CLI

The `supervise` command uses the same `SupervisedRequest` loader as the SDK and preserves the offline-only refusal for real workcells:

```bash
mkdir -p examples/lab-workcell/out/supervised
node bin/dirgha.mjs lab supervise examples/lab-workcell/supervised-request.json > examples/lab-workcell/out/supervised/result.json
node --input-type=module -e "import fs from 'node:fs'; const r=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(!r.ok) process.exit(1); fs.writeFileSync(process.argv[2],JSON.stringify(r.evidence,null,2)+'\n');" examples/lab-workcell/out/supervised/result.json examples/lab-workcell/out/supervised/evidence.json
```

Expected: six observations, two samples with three replicates each, passing assay QC, released reservations, and valid development evidence. The example approval authorizes only this simulated reference campaign.

## 6. Run the deterministic quadratic campaign

```bash
mkdir -p examples/lab-workcell/out/campaign
node bin/dirgha.mjs lab campaign examples/lab-workcell/campaign.json > examples/lab-workcell/out/campaign/result.json
node --input-type=module -e "import fs from 'node:fs'; const r=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(!r.ok) process.exit(1); fs.writeFileSync(process.argv[2],JSON.stringify(r.evidence,null,2)+'\n'); fs.writeFileSync(process.argv[3],JSON.stringify(r.reproducibility,null,2)+'\n');" examples/lab-workcell/out/campaign/result.json examples/lab-workcell/out/campaign/evidence.json examples/lab-workcell/out/campaign/reproducibility.json
```

Expected: five grid experiments, best value `0` at `x = 0, y = 0`, total cost `0` cents, and stop reason `target_reached`. Repeat into a fresh directory and compare the reports and reproducibility manifests; they must be identical. The reference-pack test performs this comparison automatically.

## 7. Verify evidence

Unsigned evidence is rejected by default. The reference pack explicitly uses
`unsigned-dev`, so pass `--allow-unsigned` to accept it as development-only
evidence:

```bash
node bin/dirgha.mjs lab verify examples/lab-workcell/out/shadow/evidence.json --allow-unsigned
node bin/dirgha.mjs lab verify examples/lab-workcell/out/supervised/evidence.json --allow-unsigned
node bin/dirgha.mjs lab verify examples/lab-workcell/out/campaign/evidence.json --allow-unsigned
```

Expected: `ok: true` and `trust: "unsigned-dev"`. Without `--allow-unsigned`
the command exits nonzero. This proves schema and hash-chain consistency, not
signer identity. A tampered bundle exits nonzero.

Ed25519-signed evidence is the default for new runs. Verify it offline with the
public key or a trust store:

```bash
node bin/dirgha.mjs lab verify ./evidence.json --public-key ./public.pem
node bin/dirgha.mjs lab verify ./evidence.json --trust-store ./trust-store.json --key-id 2026-q4
dirgha-lab-verify auto ./evidence.json --trust-store ./trust-store.json
```

TypeScript API:

```ts
import { verifyEvidenceFile } from "@dirgha/lab-sdk";

const result = await verifyEvidenceFile("./evidence.json", {
  publicKey, // Ed25519 public key from the approved key store
});
if (!result.ok) throw new Error(result.errors.join("; "));
```

Pass `{ allowUnsigned: true }` only for explicit development-only evidence.
Never place private keys in a request file or repository. A failed verification
must block downstream use of the result. See
[`TRUST-AND-VERIFICATION.md`](TRUST-AND-VERIFICATION.md).

## 8. File schemas

| File | SDK shape |
| --- | --- |
| `workcell.json` | Frozen `LabWorkcell` (`dirgha.lab.workcell/1`). |
| `protocol.json` | Frozen `LabProtocol` (`dirgha.lab.protocol/1`). |
| `shadow-request.json` | `ShadowCampaignInput`: embedded workcell/protocol plus campaign, simulation, agent, and seal fields. |
| `supervised-request.json` | `SupervisedRequest`: embedded simulated workcell/protocol, approval, samples, controls, agent, and seal. |
| `campaign.json` | `OptimizationCampaignRequest`: campaign ID, objective, policy, seed, and seal. |
| `samples.json` | Plain array of two `SupervisedSample` records, identical to the supervised request's `samples`. |

The SDK ignores unknown request fields; this pack uses only documented fields. The objective is the built-in sum of squared parameters, so it has no separate `kind` or `optimum` field. Its cost is always zero.

## 9. Clinic deployment notes

A clinic deployment handles regulated or sensitive work and must not start from the simulated approval or development seal.

- Use synthetic or properly governed de-identified data. The Lab policy rejects clinical and personal data classes; do not route patient records through this reference path.
- Obtain legal, privacy, biosafety, and information-security review for the intended use. This pack is not a certified medical device or a validated diagnostic workflow.
- Bind approvals to the protocol hash, exact parameters, sample IDs, operator, instrument identity, and execution window. Require a trained operator to remain in control.
- Commission calibrated instruments, emergency stops, access control, sample chain of custody, and audit retention before enabling physical actions.
- Keep real evidence keys in the clinic's approved key store. Use Ed25519 verification and separate signing from verification duties.
- Prefer on-premises execution and deny instrument network egress by default. If remote access is required, use an explicitly reviewed path and independently verified device identity.
- Validate failure behavior with dry runs: unavailable instrument, expired calibration, missing approval, identity mismatch, scheduler conflict, and emergency stop.
- Record software versions, contract hashes, driver versions, calibration records, and approval records alongside every run.

## 10. Company deployment notes

For a company pilot, keep the reference pack as the acceptance fixture and add a separately reviewed supervised workcell for the site.

- Assign one owner for protocol approval, one for instrument commissioning, and one for evidence verification.
- Replace simulated drivers with implementations of the existing `LabDriver` interface in a separately reviewed runtime. Set `mode: "supervised"` and preserve exact capability metadata; changing provenance in JSON is not a substitute for a real driver.
- Replace the example approval reference with a verifiable approval from the deployment's approval system. Scope it to one campaign and expire it after the run window.
- Replace `unsigned-dev` with Ed25519 and define key custody, rotation, recovery, and verifier availability (the trust store supports active/retired/revoked keys).
- Keep generated reports and evidence in an access-controlled artifact store. Hash verification does not replace authorization, retention policy, or tamper-resistant storage.
- Run the reference pack in CI as a deterministic regression fixture, then run a site acceptance test with hardware isolated before supervised commissioning.
- Do not enable network or hardware flags globally. Each workcell should declare and enforce its own boundary.

The reference pack demonstrates contract integration and evidence flow. Scientific validity, operator safety, regulatory compliance, and production readiness remain the deploying organization's responsibility.

## 11. Driver conformance

Run the built-in deterministic vectors before integrating a driver:

```bash
node bin/dirgha.mjs lab conformance simulated-liquid-handler
node bin/dirgha.mjs lab conformance simulated-plate-reader
```

For third-party drivers, call `runDriverConformance(driver, options)` from
`@dirgha/lab-sdk` and store the JSON report with the driver evidence. The full
check list, report contract and physical-execution approval rules are in
[`DRIVER-CONFORMANCE.md`](DRIVER-CONFORMANCE.md).

## 12. Protocol packs and certification registry

Review and bundle the reference protocol pack locally:

```bash
node bin/dirgha.mjs lab pack review examples/lab-protocol-pack/protocol-pack.json
node bin/dirgha.mjs lab pack bundle examples/lab-protocol-pack/protocol-pack.json
```

Create a deterministic driver certification record from a passing conformance
report, then verify a local registry:

```bash
node bin/dirgha.mjs lab conformance simulated-liquid-handler > conformance-report.json
node bin/dirgha.mjs lab certify conformance-report.json > certification.json
node bin/dirgha.mjs lab registry verify registry.json
```

These commands do not submit, publish or certify anything externally. See
[`PROTOCOL-PACKS.md`](PROTOCOL-PACKS.md) and
[`DRIVER-CONFORMANCE.md`](DRIVER-CONFORMANCE.md) for review and safety boundaries.

## 13. Multi-assay scheduling

The second workcell image shows a different instrument mix using the same compiler and runtime:

```bash
node bin/dirgha.mjs lab check examples/lab-workcell-second/workcell.json examples/lab-workcell-second/protocol.json
node bin/dirgha.mjs lab schedule examples/lab-workcell-second/workcell.json examples/lab-workcell-second/plan.json
```

`lab schedule` allocates non-overlapping half-open reservations per instrument, applies the requested gap, and reports explicit-start conflicts instead of silently shifting them. See `examples/lab-workcell-second/README.md`.

## 14. One-command demo

Run the complete offline loop in a fresh directory:

```bash
node bin/dirgha.mjs lab demo ./demo-workcell
```

It executes init, load, compile, simulate, shadow, evidence verification, supervised assay, optimization campaign, driver conformance and scheduling, then prints a JSON report with one stage per step and an overall `ok`. The command is deterministic and contacts no hardware, network, or payment system. It refuses to overwrite an existing demo directory.
