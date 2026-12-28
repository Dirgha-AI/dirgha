# Eval gate evidence

<!-- evidence: scripts/__tests__/redteam-selfaudit.test.mjs src/gateway/__tests__/injection-corpus.test.ts -->

`eval-gate.json` is the latest committed run of the offline eval gate:

```bash
node scripts/run-eval-ci.mjs --seed 0 --evidence docs/validation/evidence/eval-gate.json
```

It is a machine-readable record of one gate run: per-suite scores and
thresholds, the git commit and seed, the offline limits, and a `runHash` over
the verdicts only. Two runs with the same seed and the same fixtures produce
the same `runHash`; durations and sandbox paths are excluded, so the hash
changes only when a verdict changes.

CI runs the same command with `--evidence eval-ci-report/eval-gate.json` and
uploads `eval-ci-report/` as an artifact, so a failing run still leaves
evidence behind. Nothing here calls a model or touches the network.

Regenerate after changing a suite or a fixture, and commit the result with
the change that produced it.

## Gateway prompt-injection corpus

`gateway-injection.json` is the committed record of the frozen corpus
`fixtures/gateway/injection-corpus-v1.json` run through the gateway's inbound
scanner:

```bash
DIRGHA_GATEWAY_INJECTION_EVIDENCE_WRITE=1 npx vitest run \
  src/gateway/__tests__/injection-corpus.test.ts --no-file-parallelism --maxWorkers=1
```

The corpus holds 71 labelled cases (41 attack, 30 benign). The artifact records
every case verdict, the rule ids that fired, the `detected`/`missed`/
`falsePositives` totals, the explicit `misses` list, the corpus `sha256` and a
`runHash` over the verdicts. It contains no timestamp or commit id, so a rerun
on the same tree reproduces it byte for byte. The gate in the same test file
fails on any benign finding, any new miss, and any drop below the recorded
`minDetected`. Nothing here calls a model or touches the network; see
`docs/gateway/SECURITY-REVIEW.md` for what the corpus does and does not prove.

## Red-team self-audit

`redteam-selfaudit.json` is the latest committed run of the nightly offline
red-team self-audit:

```bash
node scripts/redteam-selfaudit.mjs
```

It scores eleven fixed corpora against the floors in
`docs/validation/redteam-selfaudit-baseline.json`, and records per-corpus
counts, the git commit, the probed host capabilities, the offline limits, and a
`runHash` over the verdicts only. The corpora are:

- DI9 sandbox red-team (`sandbox-redteam`)
- AppSec differential probes (`appsec-probes`)
- Browser QA unit contracts, no browser launch (`browser-qa-contract`)
- Gateway request-injection corpus (`gateway-injection`)
- Gateway response-injection corpus (`gateway-response-injection`)
- Malformed/adversarial receipt corpus (`receipt-malformed`)
- Guard TypeScript vs pinned WASM parity (`guard-gate-parity`)
- Offline eval CI gate (`eval-ci-gate`)
- Rust `lokahi-gate` vs pinned WASM parity (`gate-parity-rust`)
- Rust `arniko-audit` scanner library, the Scan-side instance (`arniko-audit`)
- Built-in secret scanner, TypeScript Scan-side adapter (`builtin-secret-scanner`)

The corpora take no seed and no model, so
repeating a run on the same host produces the same `runHash`; durations and
timestamps are excluded.

CI runs the same command with
`--out redteam-selfaudit-report/redteam-selfaudit.json` and uploads
`redteam-selfaudit-report/` as an artifact, so a failing run still leaves
evidence behind. Nothing here calls a model, launches a browser or touches the
network. Re-seed the baseline only from a green run and commit it with the
corpus change that produced it.

The committed baseline is checked by
`scripts/__tests__/redteam-selfaudit.test.mjs`, which also covers the planted
regression, missing-corpus, lost-test, capability-fallback tiers and
malformed-baseline paths.

## Policy decision parity

`policy-decision-parity-python.json` and `policy-decision-parity-rust.json`
are the two engines' decisions on the frozen 72-case corpus
`fixtures/policy-decision/parity-v1.json` for the shared policy-decision
contract (`docs/architecture/POLICY-DECISION-CONTRACT.md`). The Python file is
rendered by `app_server/test_policy_decision.py`; the Rust file is rendered by
`crates/lokahi-gate/tests/policy_decision_parity.rs` and pins the Python
evidence by SHA-256. Both pin the corpus by its RFC 8785 JCS SHA-256, and both
tests fail when their artifact is stale or a classification or scope
expectation drifts. Regenerate after an intentional corpus, gate or Python
engine change:

```bash
UPDATE_POLICY_DECISION_PARITY_PYTHON=1 python -m unittest app_server.test_policy_decision -v
UPDATE_POLICY_DECISION_PARITY_RUST=1 cargo test -p lokahi-gate --test policy_decision_parity
```
