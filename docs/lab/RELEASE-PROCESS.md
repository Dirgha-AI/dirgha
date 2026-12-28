# Lab release process (offline, dry-run first)

<!-- evidence: scripts/__tests__/lab-release.test.mjs -->

This process produces local release evidence only. Tagging, pushing and
publishing are human-gated and are not performed by any script here.

## 1. SBOM + copyleft gate

```bash
npm run lab:sbom          # write sbom/lab-sbom.cdx.json (gitignored)
npm run lab:sbom:check
```

`scripts/lab-sbom.mjs` builds a CycloneDX 1.5 document from `package.json` and
every `packages/lab-*/package.json`, with no external tool, network or clock:
the timestamp comes from `SOURCE_DATE_EPOCH` (default epoch) and the serial
number is derived from the component hashes, so output is byte-for-byte
reproducible. `--check` validates the package set, purls and uniqueness, the
declared license of every component, the licenses of runtime dependencies, and
(when the output file exists) that committed bytes match a fresh generation.

Copyleft gate: runtime licenses are classified as `permissive`, `copyleft` or
`unknown` from SPDX expressions. Any GPL/AGPL/LGPL/SSPL/BUSL/Elastic/OSL/EUPL/
MPL/EPL/CDDL/CC-BY-SA term is refused in-process, `unknown` fails closed, and
`OR` alternatives pass only when an alternative is permissive. The charter
allows weak copyleft behind an external process boundary; this SBOM does not
model process boundaries, so the gate is deliberately strict. The Lab packages
have zero external runtime dependencies (0 copyleft).

## 2. Release notes

```bash
npm run lab:release-notes -- --version 2.2.3
```

`scripts/lab-release-notes.mjs` extracts the `## [version] - date` section from
`CHANGELOG.md` (newest released section by default) and renders deterministic
Markdown. A missing version exits 1; a duplicated version is refused.

## 3. Dry-run release plan

```bash
npm run lab:release:dry-run
# or: node scripts/lab-release.mjs --dry-run --version 2.2.3 --out sbom/release
```

`scripts/lab-release.mjs` requires `--dry-run`, refuses `--publish`, `--tag` and
`--push`, and writes three artifacts under `--out` (default `sbom/release/`,
gitignored):

| File | Contract |
|---|---|
| `lab-sbom.cdx.json` | CycloneDX 1.5 SBOM |
| `lab-<version>-release-notes.md` | notes rendered from `CHANGELOG.md` |
| `lab-<version>-plan.json` | `dirgha.lab.release-plan/1` |

The plan always records `dry_run: true` and `publish: false`, the sorted Lab
package inventory, the SBOM summary (`components`, `runtime_dependencies`,
`copyleft_runtime: 0`) and the passing checks (`sbom-cyclonedx`,
`copyleft-runtime-free`, `release-notes`). Re-running with the same inputs is
byte-identical.

## 4. Human-gated steps (not automated)

1. Review the dry-run plan, notes and SBOM.
2. Choose the version and update `package.json`/`CHANGELOG.md` if needed.
3. Run the acceptance matrix in `RELEASE-CANDIDATE.md` at the release commit.
4. Obtain explicit approval, then tag and push.
5. Publish from CI, install the published package and run `dirgha lab demo`.

## Tests

```bash
npm run test:lab:release
```

Runs the SBOM classification/gate tests, release notes tests, dry-run planner
tests (including refusal of non-dry-run and publish flags) and the SDK surface
extraction/compile test. All offline.
