# Dirgha Lab release candidate

<!-- evidence: scripts/__tests__/lab-release.test.mjs -->

**Scope:** the current Lab foundation, plus extraction tooling.
**Status:** release candidate prepared locally. No tag, push or publish has occurred.

## Version policy

- The repository version stays in lockstep with `@dirgha/code`.
- The published npm line is already ahead of this branch's `2.1.10`; a release must be rebased onto the current line and given a new version by the release owner.
- No version bump, tag or publish happens without explicit approval.
- The tag must point at the exact commit being shipped; CI checks tag against `package.json`.

## Acceptance matrix

All commands run on `dirgha-server` (Linux) at the verified tip unless noted.

| Area | Command | Latest verified result |
|---|---|---|
| Types | `npm run typecheck` | pass |
| Lab suite | `npm run test:lab` | 801 passed, 41 files |
| Reference packs | `npx vitest run ... examples/lab-workcell examples/lab-workcell-second examples/lab-protocol-pack examples/lab-driver-template` | 22 passed |
| SBOM | `npm run lab:sbom && npm run lab:sbom:check` | 20 components, 0 copyleft runtime |
| Release | `npm run lab:release:dry-run` | plan `publish: false`, notes + SBOM written |
| SDK surface | `npm run lab:surface` | exports match declarations, consumer compiles |
| Science Kit | `python3 -m pytest packages/science-kit/tests -q` | 27 passed |
| Full suite | `npm test` | 2151 passed, 18 skipped |
| Bin tests | included in `npm test` | 18 passed |
| Package smoke | `npm run test:pack` | pass |
| Secrets scan | `node scripts/lab-secrets-scan.mjs --self-test` | 17/17 |
| Extraction | `node scripts/lab-extract.mjs --package lab-conformance --out <tmp> --check` | ok, 0 errors |

Counts are from the Waves 12–19 verification. Re-run the full matrix at the release commit before tagging.

## Known limitations

Read `SECURITY-REVIEW.md` before announcing. Summary:

- Internal self-audit only; no external review yet.
- LB4 trust hardening landed: Ed25519 is the default for evidence, fleet releases and audit exports; unsigned evidence requires explicit opt-in; trust store rotation/revocation and an offline verifier CLI are available. Remaining limitations: no external review/fuzzing, no production hardware drivers, no external anchoring service integration (anchor hook only).
- No production instrument driver. Every driver is simulated, shadow, or supervised-only.
- No wet-lab or clinical evidence. Simulated data only.
- Console is loopback-only, read-only, and has no authentication; do not expose it beyond the host.

## Release checklist

1. Finish any remaining waves and merge to the release branch.
2. Choose the version and update `package.json` and `CHANGELOG.md`.
3. Run the full acceptance matrix at the release commit on Linux.
4. Record the evidence with commit, host and date.
5. Obtain explicit approval for push, tag and publish.
6. Push the branch and tag; let CI build and publish.
7. Install the published package and run `dirgha lab demo`.
8. Announce with evidence links, not just test counts.
