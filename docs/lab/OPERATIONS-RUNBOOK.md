# Operations runbook

For operating a Dirgha Lab installation. Simulation and supervised execution
only until real drivers are commissioned and approved.

## Install and upgrade

```bash
npm i -g @dirgha/code@<approved-version>
dirgha --version
dirgha lab --help
dirgha lab demo ./demo-workcell
```

Upgrade only from an approved release. Keep the previous version available for
rollback.

## Verify an installation

```bash
dirgha lab conformance simulated-liquid-handler
dirgha lab conformance simulated-plate-reader
dirgha lab bench offline > benchmark-report.json
```

Every command prints JSON and exits nonzero on failure.

## Keys

- Fleet release sealing and verification read `DIRGHA_FLEET_HMAC_KEY` from the
  environment. Never write the key to a file, argument list, report or repository.
- Campaign evidence supports HMAC and Ed25519 through the TypeScript API. Use
  separate signing and verification custody in production.

## Evidence

- Store campaign bundles, conformance reports and certification records in an
  access-controlled artifact store.
- Verify before trusting: `dirgha lab verify <evidence.json>`.
- Unsigned development evidence is for development only.

## Update and rollback

1. Verify the sealed release: `dirgha lab fleet verify <sealed-release.json>`.
2. Inspect the plan: `dirgha lab fleet rollback <current.json> <previous.json>`.
3. Apply: `dirgha lab fleet apply <sealed-release.json> <state.json>`.
4. If health fails, the agent rolls back automatically; restore a backup with
   `dirgha lab fleet restore <backup.json> <state.json>`.

No command in this runbook contacts real hardware or the network.

## Incident response

1. Stop: clear active work and do not start new campaigns.
2. Preserve evidence: copy state, logs and evidence bundles before changing anything.
3. Identify: which instrument, release and campaign.
4. Contain: roll back the fleet state if a release is implicated.
5. Recover: restore from a verified backup; re-run conformance.
6. Report: commit, timeline, affected evidence, and open findings.
7. Follow up: add a regression test before closing.

## Troubleshooting

| Symptom | Check |
|---|---|
| `lab` command missing | Installed version too old; upgrade. |
| SDK not built in a source checkout | `npm run build:lab-sdk`. |
| SBOM check fails after adding a package | `npm run lab:sbom` then check. |
| Fleet seal refuses | `DIRGHA_FLEET_HMAC_KEY` is unset. |
| Evidence verification fails | Bundle was tampered with or is signed with a different key. |

## Support boundary

This runbook covers software operation. Wet-lab safety, regulatory compliance,
clinical use and instrument commissioning are the deploying organization's
responsibility and require qualified human oversight.
