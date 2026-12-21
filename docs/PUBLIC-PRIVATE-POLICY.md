# Public vs private documentation policy

**Status:** policy, 21 Dec 2026. Applies to `Dirgha-AI/dirgha` (public repository) and the
private workspace (`D:\Programs\Capy\workspace\mission-control\`).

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

## Private workspace (`D:\Programs\Capy\workspace\mission-control\`) holds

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
