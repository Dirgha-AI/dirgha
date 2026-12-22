# Eval gate evidence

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

## Red-team self-audit

`redteam-selfaudit.json` is the latest committed run of the nightly offline
red-team self-audit:

```bash
node scripts/redteam-selfaudit.mjs
```

It scores three fixed corpora — the DI9 sandbox red-team suite, the AppSec
differential probe suite, and the Browser QA unit contracts (no browser is
launched) — against the floors in
`docs/validation/redteam-selfaudit-baseline.json`, and records per-corpus
counts, the git commit, the probed host capability, the offline limits, and a
`runHash` over the verdicts only. The corpora take no seed and no model, so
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
regression, missing-corpus, lost-test, capability-fallback and malformed-
baseline paths.
