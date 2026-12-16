# Offline Lab Workcell Reference Pack

This directory is a complete, hardware-free reference workcell for the Dirgha Lab foundation. It exercises the same contracts and SDK entry points used by the shadow runner, supervised assay runner, deterministic simulator, evidence sealer, and campaign optimizer.

Nothing in this pack contacts hardware or the network. The two instruments are deterministic simulations, both samples are synthetic, and the approval reference is a local example rather than a production authorization.

## Files

| File | Purpose |
| --- | --- |
| `workcell.json` | `dirgha.lab.workcell/1` with simulated liquid-handler and plate-reader capabilities. |
| `protocol.json` | `dirgha.lab.protocol/1` thermostability assay: one dispense and one three-replicate measurement for each of two samples. |
| `shadow-request.json` | Self-contained `ShadowCampaignInput` with embedded workcell and protocol. |
| `supervised-request.json` | Self-contained `SupervisedRequest` with an example approval, two samples, and a control. |
| `campaign.json` | `OptimizationCampaignRequest` for deterministic grid search over a quadratic objective. |
| `samples.json` | Standalone array of the same two synthetic `SupervisedSample` registrations embedded in the supervised request. |
| `reference-pack.test.ts` | Offline integration checks for parsing, frozen validators, SDK requests, and campaign determinism. |
| `.gitignore` | Excludes generated run output and temporary test directories. |

The SDK request files deliberately embed complete workcell and protocol objects. `samples.json` is a convenience registry, not a separate SDK loader input; keep its records identical to `supervised-request.json.samples`.

## Expected outputs

The CLI emits one JSON result on stdout. The examples below save that result and extract its embedded evidence bundle for verification.

### Shadow run

The shadow runner validates the workcell and protocol, compiles four actions, and simulates them without calling `LabDriver.execute()`.

Expected results:

- four succeeded actions: two dispenses and two measurements;
- estimated and observed duration of 4 simulated seconds;
- no observations and no physical actuation;
- a campaign evidence bundle whose hash chain verifies;
- `trust: "unsigned-dev"` with the supplied development seal.

Saved output:

- `out/shadow/result.json`: complete `ShadowCampaignReport`;
- `out/shadow/evidence.json`: the report's embedded `CampaignEvidenceBundle`.

### Supervised simulated run

The SDK supervised API validates and simulates first, checks readiness, reserves both samples and both instruments, and invokes deterministic offline drivers.

Expected results:

- four succeeded actions;
- six observations: three at 62.4 C for `sample-a` and three at 67.8 C for `sample-b`;
- zero coefficient of variation for each sample and passing assay QC;
- all inventory and scheduler reservations released after the run;
- a campaign evidence bundle whose hash chain verifies;
- `trust: "unsigned-dev"` with the supplied development seal.

Saved output:

- `out/supervised/result.json`: complete `SupervisedAssayReport`;
- `out/supervised/evidence.json`: the report's embedded `CampaignEvidenceBundle`.

The offline reader repeats the configured `tm_c` value exactly. This makes the pack reproducible; it does not model thermal denaturation, pipetting error, reader noise, or scientific variability.

### Quadratic campaign

The SDK campaign minimizes `x^2 + y^2` using the deterministic grid policy. The grid has three levels per dimension over `[-2, 2]`, with `y` varying fastest.

Expected results:

- the fifth proposal is `x = 0, y = 0`;
- best value `0`, total cost `0` cents, and stop reason `target_reached`;
- five completed experiments, below the budget of nine;
- identical experiment traces, reports, and reproducibility manifests on repeated fresh runs;
- a campaign evidence bundle that verifies offline.

Saved output:

- `out/campaign/result.json`: complete `CampaignRunResult`;
- `out/campaign/evidence.json`: the result's embedded campaign bundle;
- `out/campaign/reproducibility.json`: the result's reproducibility manifest.

The SDK's built-in quadratic instrument always records `cost_cents: 0`; the reference request therefore does not declare a cost budget.

## Safety boundary

This pack is an integration example, not a laboratory safety case or a validated scientific protocol.

- All provenance is `simulated`; observations must never be presented as real measurements.
- The SDK refuses supervised requests whose workcell provenance is `real`. It has no hardware actuation path.
- `unsigned-dev` evidence proves internal hash consistency only. It does not establish signer identity or production trust.
- The supervised approval is scoped to `reference-simulated-assay-001`; it authorizes no physical work.
- No sample may contain patient data, personal data, clinical data, or confidential company data.
- Real work requires site risk assessment, calibrated instruments, trained operators, approved SOPs, sample traceability, emergency stops, and independent review.
- Do not change provenance or substitute a driver to make a real run pass. Hardware enablement requires a separately reviewed supervised runtime and deployment.

## Replacing simulated drivers with real supervised drivers

Driver replacement is a code and commissioning task, not a JSON flag change. The offline SDK will continue to reject real workcells; a real deployment needs a separately reviewed runtime.

1. Implement the existing `LabDriver` interface for each real instrument: `identify`, `health`, `calibration`, `capabilities`, `read`, `execute`, and `stop`.
2. Set the driver's `mode` to `supervised`. The current shadow transport/adapter is not a physical-execution approval and must not be repurposed as one.
3. Match `capabilities()` exactly to the protocol's instrument IDs, action names, effects, risk levels, reversibility, and parameter declarations. Preserve the liquid handler's physical/moderate/irreversible metadata.
4. Make `identify()` return stable instrument identity, `health()` fail closed when unavailable, and `calibration()` return a current valid calibration record.
5. Keep the approval reference bound to the exact protocol hash, parameters, sample IDs, operator, and execution window. Reject missing, expired, or out-of-scope approval before any actuation.
6. Remove simulated `tm_c` inputs from the real measurement path. Configure the real reader's acquisition method and return real `dirgha.lab.observation/1` records with artifact hashes and `provenance: "real"`.
7. Register the real drivers in `WorkcellRegistry` and update the commissioned workcell declaration. Set workcell and capability provenance to `real` only after site acceptance.
8. Use a production evidence seal, preferably `ed25519-v1`, with separately managed keys. Keep `unsigned-dev` for local examples only.
9. Test refusal paths before motion: missing approval, expired calibration, unhealthy instrument, unknown sample, scheduler conflict, malformed parameters, and emergency stop.
10. Commission behind physical interlocks and local supervision. Network policy, retention, audit access, and incident response belong to the deploying clinic or company.

The existing Opentrons adapter defaults to shadow mode and supports only safety stop in supervised mode. A real liquid-handler execution path therefore needs a separately reviewed supervised adapter; this pack does not provide or imply one.

## Schema alignment

The request documents match the Wave 6 SDK's actual TypeScript input shapes:

- `ShadowCampaignInput`: `campaign_id`, complete `workcell`, complete `protocol`, optional simulation options, agent, and seal;
- `SupervisedRequest`: `campaign_id`, `approval_ref`, complete simulated `workcell`, complete `protocol`, sample registrations, optional controls, agent, and seal;
- `OptimizationCampaignRequest`: `campaign_id`, `objective`, `policy`, optional seed, and seal.

The embedded workcell, protocol, and campaign objective retain the existing frozen contract shapes. There are no provisional schema identifiers or relative file-reference fields in the requests. `samples.json` is a plain array because the SDK accepts the sample array inside the supervised request.

## Offline verification

From the repository root:

```powershell
npm ci
npm run typecheck:lab
npm run test:lab
npx vitest run --config vitest.offline.config.ts examples/lab-workcell/reference-pack.test.ts
```

After building the SDK:

```powershell
npm run build:lab-sdk
node bin/dirgha.mjs lab check examples/lab-workcell/workcell.json examples/lab-workcell/protocol.json
node bin/dirgha.mjs lab shadow examples/lab-workcell/shadow-request.json
node bin/dirgha.mjs lab campaign examples/lab-workcell/campaign.json
```

The CLI exposes the same offline supervised path through `node bin/dirgha.mjs lab supervise examples/lab-workcell/supervised-request.json`; see `docs/lab/QUICKSTART.md` for output capture and verification.
