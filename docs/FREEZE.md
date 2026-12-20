# Freeze checklist (UN11)

Purpose: stop adding surface area and finish what exists. This file is the
gate list for the freeze; the owner signs off at the bottom. It complements
the decision record in `DECISIONS/2026-12-19-singular-vision.md` §2.5.

## Gates

Each gate is a command a reviewer can run. "Status" records the last run in
this branch, not a promise about future trees.

| Gate | Command | Status |
|---|---|---|
| Typecheck (TypeScript) | `npx tsc --noEmit -p tsconfig.json` | green (2026-12-19, UN11 branch) |
| Docs truth pass | `node scripts/docs-truth.mjs` | green: 103 files, 0 unsupported claims (2026-12-19) |
| Evidence index current | `node scripts/evidence-index.mjs --check` | green (2026-12-19) |
| Module manifest backed | `node scripts/module-manifest-check.mjs` | green: 2 modules, docs + tests each (2026-12-19) |
| Doc tooling tests | `node --test scripts/docs-truth.test.mjs scripts/evidence-index.test.mjs scripts/module-manifest-check.test.mjs` | green: 16 tests (2026-12-19) |
| Offline test suite | `npm test` | not run in UN11 on this host; CI gate |
| SBOM | `npm run sbom` and `npm run lab:sbom:check` | owner/CI gate |
| Licence registers | `npm run licences:reference` plus the npm licence register in `docs/licences.md` | owner/CI gate |
| No new surface area | review: no new module, brand, command or dependency without an owner decision | owner gate |

The full suite and the packaging gates are listed for completeness because
they need CI or a bigger host than the 2-core/8 GB worker that produced this
file. The four local gates above are the ones this branch can prove.

## What "no new surface" means

- No new top-level module or product name; a capability becomes a feature of
  an existing module (the naming decision is in the singular-vision record).
- No new runtime dependency without a provenance record
  (`app_server/_upstream/PROVENANCE.json` pattern) and a licence check.
- No new CLI verb, MCP tool or desktop route without a test and a doc update.
- Unfinished work stays labelled as unavailable; nothing is renamed to look done.

## Claim markers

`scripts/docs-truth.mjs` verifies claims it can check mechanically. Write
them explicitly when the text is not self-evident:

```md
<!-- claim: version=2.2.3 -->                  compared with package.json
<!-- claim: tag=v2.2.3 -->                      tag must exist
<!-- claim: file=docs/FREEZE.md -->             path must exist
<!-- evidence: src/feature/__tests__/x.test.ts -->  backs a qualitative claim
```

- A line claiming a capability (the exact words the scanner looks for are
  listed in `scripts/docs-truth.mjs`) needs an evidence marker comment
  on the same or one of the two preceding lines, or an allowlist entry.
- `docs/claims-allowlist.json` holds intentional exceptions (scope limits,
  quoted upstream wording, historical release records). Every entry needs a
  `reason`; `expires` is honoured, and an entry that matches nothing is an
  error, so the allowlist cannot silently rot.
- Links, `Dirgha <version>` mentions and `Latest tag v<version>` mentions are
  checked automatically in `README.md`, `CHANGELOG.md` and `docs/**/*.md`.

## Evidence pointers

`docs/EVIDENCE-INDEX.md` maps each doc to the test files that reference it and
the last commit that touched it. Docs without a test are listed as orphans;
`docs/evidence-index.config.json` records which docs are records rather than
feature docs and why. In a shallow clone the last-commit column is only as
accurate as the available history.

## Owner actions (not automatable)

These are explicitly open. Nobody but the owner can close them:

- [ ] Merge the open PR queue (freeze means the queue drains, not grows)
- [ ] Send the external-audit RFP and collect three quotes
- [ ] Choose the auditor and record scope, price and start date
- [ ] Review the orphan list in `docs/EVIDENCE-INDEX.md` and accept or assign each one
- [ ] Sign off the freeze (singular-vision record §2.5)
- [ ] Cut the release/tag after the gates above are green in CI
