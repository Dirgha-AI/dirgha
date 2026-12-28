# Public vs private documentation policy

**Status:** policy, 21 Dec 2026. Applies to `Dirgha-AI/dirgha` (public repository) and the
private workspace (`mission-control/`, outside this repository).

## Public repository (`Dirgha-AI/dirgha`) may contain

- Architecture and taxonomy: `docs/architecture/*`, `docs/ARCHITECTURE.md`, `docs/design/`
  style token docs, ADRs (`docs/adr/`).
- Experience atlas: screen/flow inventory and standards traceability
  (`docs/experience/*`), rendered screenshot evidence (`docs/validation/screenshots/`).
- Product overview: `docs/product/01-WHAT-DIRGHA-IS-NOW.md` (sanitized, in-repo evidence
  only), `docs/product/README.md`.
- Verification evidence: dated gap-matrix artifact (`docs/validation/desktop-gap-matrix.json`),
  benchmark/perf evidence files (`desktop/evidence/`), eval/CI contracts, `KNOWN-LIMITS.md`.
- Honest limits, install/usage docs, agent integration docs, changelog/releases.

## Public repository must NOT contain

- Pricing ladders, fundraising/investor strategy, business model or unit economics.
- Internal dated status ratios that are not backed by a committed artifact (e.g. program
  parity totals carried from the private workspace).
- Internal workspace paths (`mission-control/...`, `ralph-parity-...`, temp scripts) or
  private evidence references.
- Unfixed security/risk findings, threat models, red-team results, or proposed-fix backlogs
  that describe exploitable weaknesses before the fix ships.
- Competitive/positioning teardowns, SWOT, moat/risk analysis, grant strategy.
- Any secret, token, key or credential (never, in any branch).

## Private workspace (`mission-control/`, outside this repository) holds

- `product-research/` — the strategy/benchmark/risk/pitch/first-principles research set
  (`01`–`06`), pricing ladder, unit economics, pilot-readiness findings, unfixed-risk
  findings, internal benchmark baselines and targets.
- `STACK-STATUS.md`, evidence packs, session ledgers, gap-matrix sources.
- Backup: private Gitea `salik/brain` (never GitHub).

## Handling

- When a doc mixes public and private content, split it: sanitized public version in the
  repo, full version in `mission-control/product-research/`.
- Once a finding is fixed and shipped, a sanitized public summary may move to
  `docs/KNOWN-LIMITS.md` or `docs/experience/` with a dated evidence command.
- Removal from the public working tree does not rewrite history; any history scrub needs
  the owner's explicit approval.

## Automated checks

Three checkers enforce the rules above. They use the Node standard library only, so they
need no install, and each exits non-zero when it finds something. All three run on every
push in the `docs-freeze` job of `.github/workflows/ci-heavy.yml`.

- `node scripts/check-public-docs.mjs` — scans `docs/**/*.md` plus `README.md` and
  `AGENTS.md` for the four rule families above: internal workspace paths,
  pricing/fundraising/unit economics, internal status ratios, and competitor product
  names. Add `--verbose` to also print allowlisted scanner-context hits, or `--json` to
  list each exempt file with its reason. Current run: 211 files, 0 findings,
  0 allowlisted, 2 exempt — this policy file and `docs/release/NAME-POLICY.md` are exempt
  because they exist to enumerate these very patterns.
- `node scripts/check-doc-paths.mjs` — resolves backticked repository paths in the public
  doc sets (`docs/architecture/`, `docs/experience/`, `docs/product/`,
  `docs/operations/`). A missing path fails the run; an imprecise one (the file exists but
  the doc omits its prefix) is reported as informational. Current run: 26 files scanned,
  469 paths checked, 0 missing, 37 imprecise, 5 exempt (build output, planned or
  historical references).
- `node scripts/docs-truth.mjs` — checks claims against the repository: markdown links
  resolve, `Dirgha <version>` mentions match `package.json`, `Latest tag vX` mentions name
  a real git tag, and qualitative claims carry an evidence marker or a dated allowlist
  entry. Current run: 212 files, 0 unsupported claims, 29 allowlisted.

Run all three before opening a docs change; CI repeats them on the push.
