# Red team campaigns

Dirgha RedTeam is a closed self-audit loop running on the existing security
plane:

```
find -> prove -> gate -> attack -> heal -> re-attack -> learn
```

The loop is an orchestrator plus injectable stage adapters. It introduces no
new policy engine and no new ledger: scope and campaign evidence are canonical
`dirgha.receipt/v1` receipts, and the scope ledger reuses the shared
hash-chained entry format.

Implementation: `src/redteam/` (`scope.ts`, `catalog.ts`, `campaign.ts`,
`fixture-campaign.ts`). Tests: `src/redteam/__tests__/`.

## Signed scope

A campaign only runs inside a scope document signed as a canonical receipt
(kind `redteam.scope`). A scope names:

- **targets** — `owned_path` (absolute local path), `loopback_url` (an
  http(s) origin on `127.0.0.0/8`, `::1` or `localhost`) or `sandbox_fixture`
  (a named in-repo fixture);
- **expiry** — `issued_at` / `expires_at`;
- **caps** — maximum iterations, maximum spend in USD and an optional
  wall-clock limit.

Verification fails closed by name on anything unsigned, tampered, expired,
not yet valid, over a cap, or outside the requested target. Public IP
addresses and third-party domains are rejected both when a scope is built and
again when it is verified, so hand-editing a scope cannot widen it. Signed
scopes are appended to a hash-chained scope ledger, which refuses to extend a
ledger that does not already verify.

## Campaign contract

`runCampaign` owns ordering, state and evidence:

- stages always run in the loop order above; a missing adapter is recorded as
  `not_attempted`, never invented, and a campaign with any non-completed stage
  ends `partial`, never `completed`;
- campaign state (`state.json`) is persisted after every stage;
- budgets are the tighter of the signed scope caps and any explicit request,
  and exhausting one halts the campaign with a reason such as
  `budget_exhausted:iterations` or `budget_exhausted:spend`;
- every executed stage transition writes one canonical campaign receipt
  (kind `redteam.campaign`) whose payload carries the previous receipt's
  SHA-256, so the receipts form a digest chain;
- a stage that throws, reports `failed`, or returns a malformed outcome halts
  the campaign and is recorded as failed.

A campaign directory holds `scope.json` (the signed scope), `state.json` and
`receipts.jsonl` (one canonical receipt per line). `verifyCampaignArtifact`
re-verifies the scope, every receipt signature, the digest chain and the
state/head agreement offline; changing one byte fails it.

## The loop stages

The v1 proof campaign (`createAppSecFixtureStages`, `runAppSecFixtureCampaign`)
drives the existing AppSec differential fixture against a loopback target. All
seven stages are wired; the receipts say exactly what each one did.

- **find** runs the deterministic AppSec probe runner and writes each
  confirmed finding's evidence, regression test and receipt.
- **prove** re-checks those artifact digests and re-runs each generated
  regression test against the target, requiring the test to fail (the
  weakness must reproduce) before the finding counts as proved.
- **gate** maps each proved finding through the attack-class catalog to the
  single class that claims that exact fixture case, derives the Guard rule
  proposal for the finding (`fromAppSecReceipt` -> `proposeGuardRule`), and
  evaluates it in the real Guard engine with built-ins disabled. The attack
  call must be denied by the proposed rule itself, not by default-deny. The
  proposal stays a draft: the campaign writes no Guard rules file, requests no
  approval and changes no policy.
- **attack** executes the finding's probe again and requires the finding
  verdict to reproduce.
- **heal** calls the AppSec heal proposal (`src/appsec/heal.ts`): a draft
  patch in an isolated git worktree, accepted only when the regression test
  fails before the patch and passes after it. The campaign never applies the
  patch to the caller's tree and never pushes.
- **re-attack** applies that verified patch inside the isolated worktree,
  boots the fixture from the patched tree, re-runs the probe and requires a
  clean verdict. A weakness that still reproduces fails the campaign, and the
  worktree is restored to its base commit either way.
- **learn** writes a deterministic summary artifact: per finding the class,
  the Guard rule proposal and decision, the heal rule, patch digest and
  before/after exit codes, and the re-attack verdict; plus a coverage delta
  that lists, per touched class, which catalog-claimed cases were exercised
  and which were not. It inflates no coverage claim.

Every stage is fail-closed and injectable: a missing predecessor, an unmapped
catalog case, a refused rule proposal, a non-deny Guard decision, a heal
refusal, an unverified heal, a still-vulnerable re-attack or a worktree that
cannot be restored fails the stage and halts the campaign. The probe runners
and the heal proposer can be replaced in tests or by future adapters as long
as they keep the same verdict/proposal contract.

## Honest limits

There is no attack-success-rate claim yet. The catalog (`catalog.ts`) maps
public taxonomies to probe templates, but only the AppSec fixture corpus is
executed by this campaign; the sandbox, MCP, approval, manifest, AgentDojo and
browser-journey suites are registered evidence, not part of this loop. No
stage calls a live model, and there is no mutation engine or self-modification
archive. A campaign is not a penetration test and never targets anything
outside its signed scope.

## CLI

`dirgha redteam` exposes the same offline machinery without a script or a
model. Every action is deterministic for a given tree: no network, no live
model, no browser, no timestamps in printed output.

```sh
# Attack-class coverage from the live catalog (full report with --json).
dirgha redteam catalog

# The nightly self-audit scorer: fixed corpora, committed floors.
dirgha redteam self-audit
dirgha redteam self-audit --corpus=browser-qa-contract --no-self-test --json

# The v1 AppSec fixture campaign on loopback, then offline receipt
# verification. Refuses to append to an existing campaign artifact.
dirgha redteam campaign
dirgha redteam verify .dirgha/redteam/campaign
```

`catalog` reports exactly what the catalog can back. On the current tree:

```
Attack-class coverage: 12/12 covered, 0 partial, 0 none
  covered approval_bypass — N verified claim(s)
  ...
Suites registered: 13
```

`self-audit` runs `scripts/redteam-selfaudit.mjs` in-process (the same
`runSelfAudit` entrypoint the nightly workflow calls), scores each corpus
against `docs/validation/redteam-selfaudit-baseline.json`, and prints one line
per corpus plus totals. `--corpus=<id[,id]>` restricts the run and scores the
selected corpora against their committed floors; it does not lower a floor.
`--no-self-test` skips `scripts/__tests__/redteam-selfaudit.test.mjs`. Exit 0
only when every selected corpus is green.

The corpora are `sandbox-redteam`, `appsec-probes`, `browser-qa-contract`,
`gateway-injection`, `gateway-response-injection`, `receipt-malformed`,
`guard-gate-parity`, `eval-ci-gate` and `gate-parity-rust`. Each entry invokes
the repo's real test or gate command (the committed vitest file, the offline
eval gate, or `cargo test -p lokahi-gate --test gate_parity`), and any
non-zero exit, missing report, lost test case or exercised count below its
floor fails the audit. The committed floors live in
`docs/validation/redteam-selfaudit-baseline.json`; the latest committed run
(`docs/validation/evidence/redteam-selfaudit.json`) records 114/114 tests
across the nine corpora, and a fresh run reports its own counts against the
same floors.

`campaign` runs `runAppSecFixtureCampaign` against the in-repo AppSec loopback
fixture and then `verifyCampaignArtifact` over the written directory: signed
scope, every campaign receipt signature, the receipt digest chain and the
state/head agreement. The loop is the v1 fixture, so its clock is fixed and
its receipts are signed with a deterministic fixture key derived from a fixed
label — not a Dirgha identity key. Verify errors name a reason and never print
file contents. A tampered receipt or state file fails with exit 1.

Campaign artifacts land in `.dirgha/redteam/campaign` (or `--out=<dir>`);
`verify <dir>` re-checks one offline. `--at=<iso>` verifies at a chosen
instant when a scope window is being reproduced; the default is the fixture
clock the CLI writes with.
