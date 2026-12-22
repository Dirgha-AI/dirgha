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

Implementation: `src/redteam/` (`scope.ts`, `campaign.ts`,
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
  `not_attempted`, never invented;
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

## What runs today

The v1 proof campaign drives the existing AppSec differential fixture:
`find` runs the deterministic probe runner and `prove` re-checks each
finding's artifact digests and re-runs its generated regression test against
the target, requiring the test to fail (the weakness must reproduce). The
`gate`, `attack`, `heal`, `re-attack` and `learn` stages are honest stubs that
report `not_attempted` until their adapters land.

There is no attack-success-rate claim yet: the corpus adapters, mutation
engine, heal proposal and self-modification archive are planned. A campaign
is not a penetration test and never targets anything outside its signed
scope.
