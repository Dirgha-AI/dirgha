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
