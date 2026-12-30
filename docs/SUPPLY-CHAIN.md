# Supply-chain baseline (T-159)

Baseline recorded 2026-12-07 on the integration worktree. State vocabulary:
**done** (implemented and exercised here), **done (config)** (configuration
committed; effect starts when the external service/tool runs — no live
evidence is claimed), **needs-a-tool** (binary absent on this host; nothing
was installed), **needs-a-credential** (signing identity/key not present),
**documented-exemption** (deliberately not enabled, with rationale).

| # | Control | State | Artefact / evidence |
|---|---------|-------|---------------------|
| 1 | npm lockfile-only installs | done | `package-lock.json` committed; every workflow installs with `npm ci` (`.github/workflows/ci-heavy.yml`, `nightly-e2e.yml`, `publish.yml`, `desktop-release.yml`). `desktop/` has its own committed lockfile. |
| 2 | npm `ignore-scripts` | documented-exemption | `.npmrc` sets `ignore-scripts=false` with the reasoning in the file: the offline suite requires the native `better-sqlite3` binding at import time, and that binding is built by its install script, so a blanket `ignore-scripts=true` breaks a clean-checkout `npm ci` → test run. Hardened environments that never run tests or native bindings can opt in per invocation: `npm ci --ignore-scripts`. Residual gap: dependency lifecycle scripts still run during normal dev/CI installs. |
| 3 | Update cooldown — Renovate | done (config) | `renovate.json`: `"minimumReleaseAge": "7 days"` (global, all managers). Forge-agnostic. Takes effect once Renovate is onboarded on the forge; no runner evidence here. |
| 4 | Update cooldown — Dependabot | done (config) | `.github/dependabot.yml`: `cooldown` on the npm, cargo and github-actions entries — `default-days: 7`, `semver-major-days: 14`, `semver-minor-days: 7`, `semver-patch-days: 7`. GitHub-only; Renovate covers other forges. |
| 5 | Python hash-pinned lock | done | `desktop/sidecar-requirements.lock` regenerated with `uv pip compile --generate-hashes`. 67 packages, versions identical to the previous lock (verified by pin comparison), 1,681 sha256 hashes added. The sole Python requirements input is `desktop/sidecar-requirements.in` (all direct pins `==`); `app_server/pyproject.toml` declares no dependencies, so no new input was created. Install path `desktop/scripts/setup-sidecar-env.py` installs this lock with pip, which enforces the hashes now present. |
| 6 | Rust licence/ban/source policy | done | `deny.toml` at the root workspace. Allow-list grounded in `cargo metadata --format-version 1 --locked` (103 packages; expressions composed only of MIT, Apache-2.0, Apache-2.0 WITH LLVM-exception, BSD-1-Clause, BSD-3-Clause, CC0-1.0, MIT-0, Unicode-3.0, Unlicense, Zlib). Bans encode the T-289 floors (ed25519-dalek `< 3.0.0`, curve25519-dalek `< 5.1.0`, RUSTSEC-2026-0620). Validated with cargo-deny 0.22.3 (`advisories ok, bans ok, licenses ok, sources ok`) and enforced in CI by `.github/workflows/cargo-deny.yml`. Scope: root workspace only; `desktop/src-tauri` is a separate workspace. |
| 7 | Rust advisory audit | done (CI) | `cargo deny check advisories` runs in `.github/workflows/cargo-deny.yml` against `deny.toml` `[advisories]` v2 (yanked deny, unsound/unmaintained all). `cargo-audit` remains an optional local tool. |
| 8 | SBOM per release (CycloneDX + SPDX) | needs-a-tool (script done) | `scripts/sbom.mjs` (also `npm run sbom`) runs Syft for both formats, writes `sbom/sbom.cyclonedx.json` + `sbom/sbom.spdx.json`, and is wired into `scripts/release-checklist.sh` step 8. Syft is absent on this host, so generation is unverified here; the script prints the exact command and exits 1 in that case. `sbom/` is gitignored (attach to the release, do not commit). |
| 9 | Artefact signing (cosign) | needs-a-tool + needs-a-credential | Placeholder step 9 in `scripts/release-checklist.sh` (warns, does not gate). `cosign` is absent and no signing key pair or keyless OIDC identity is configured. Commands are documented below. Private keys must never be committed (`*.key` is gitignored). |

## Commands that were run for this baseline

Python lock (from `desktop/`; uv is invoked as `py -m uv` because no
standalone `uv` is on PATH on this host):

```text
py -m uv pip compile sidecar-requirements.in --output-file sidecar-requirements.lock --python-version 3.12 --universal --generate-hashes
Resolved 67 packages in 2.24s        EXIT=0
```

Tool presence check (`Get-Command`): `syft`, `cosign`, `cargo-deny`,
`cargo-audit` → NOT FOUND; `cargo` present. Licences extracted from
`cargo metadata --format-version 1 --locked` (103 packages, no package
without a licence expression).

## Founder / tooling actions (nothing here was installed by the baseline)

```powershell
# Rust policy + audit (compiles from source; allow several minutes of CPU)
cargo install cargo-deny cargo-audit
cargo deny check advisories licenses bans sources
cargo audit

# SBOM (Syft binary from https://github.com/anchore/syft/releases)
node scripts/sbom.mjs
# exact equivalent:
# syft packages . -o cyclonedx-json=sbom/sbom.cyclonedx.json -o spdx-json=sbom/sbom.spdx.json

# Signing (cosign binary from https://github.com/sigstore/cosign/releases;
# one-time: cosign generate-key-pair, keep cosign.key out of git)
cosign sign-blob --key cosign.key --output-signature sbom/sbom.cyclonedx.json.sig sbom/sbom.cyclonedx.json
cosign verify-blob --key cosign.pub --signature sbom/sbom.cyclonedx.json.sig sbom/sbom.cyclonedx.json
# keyless alternative (OIDC identity, no key file):
# cosign sign-blob --yes --output-signature <artefact>.sig <artefact>
```

To sign: the npm tarball, both SBOM files, and any native/desktop release
artefact. The release-checklist placeholder (step 9) announces the commands
and reports which credential is missing until this is wired for real.

## Keeping the Python lock current

From `desktop/`, after editing `sidecar-requirements.in`:

```powershell
py -m uv pip compile sidecar-requirements.in --output-file sidecar-requirements.lock --python-version 3.12 --universal --generate-hashes
```

Review the diff before committing: version changes should be deliberate, and
the hash lines are the integrity evidence for the install.
