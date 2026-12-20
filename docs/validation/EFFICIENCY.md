# Efficiency gate

`scripts/efficiency.mjs` measures the same things the same way, records them
in a baseline, and fails when a metric regresses past its band. It is a
manual/CI gate, not part of `npm test`.

```sh
node scripts/efficiency.mjs measure     # write the baseline
node scripts/efficiency.mjs check       # measure again and compare (exit 1 on regression)
node scripts/efficiency.mjs check --update   # intentional baseline refresh
```

npm aliases: `npm run efficiency:measure`, `npm run efficiency:check`.
Tests for the gate itself: `npm run test:efficiency` (offline, no build).

## Metrics

Every metric stores its value **and the command that produced it** next to a
host block (platform, CPU count, memory, Node version, 1-minute load average at
measurement time). A number without its command does not count.

| id | How it is measured | Unit | Gate |
|---|---|---|---|
| `cli_startup` | median of 5 runs of `node bin/dirgha.mjs --version`, wall time | s | 10% |
| `cli_rss` | peak RSS (`%M`) of the same 5 runs | KB | 10% |
| `test_runtime` | median of 3 runs of a small targeted suite (`--tests`, default `node --test scripts/orch-schedule.test.mjs`) | s | 15% |
| `bundle_size` | sum of `zlib.gzipSync(file, { level: 9 })` over every file under `dist/`; skipped with a reason when `dist/` does not exist | KB gz | 10% |
| `package_size` | `du -sk` over the existing, non-gated paths in `package.json#files` (nested paths de-duplicated) | KB | none — recorded for trend |

The targeted suite is deliberately small and offline so the gate runs on a
bare checkout without a `dist/` build. Point `--tests` at a bigger suite when
you want a release-grade number; the exact command is recorded in the baseline
and reused by `check` unless overridden.

## Bands

Each metric has a warn band and a fail band, expressed as a percentage above
the baseline (`scripts/efficiency.mjs`):

| Metric | Warn | Fail |
|---|---|---|
| `cli_startup` | > 5% | > 10% |
| `cli_rss` | > 5% | > 10% |
| `test_runtime` | > 7.5% | > 15% |
| `bundle_size` | > 5% | > 10% |
| `package_size` | — | — |

The warn band is the noise floor: this gate runs on shared, 2-core hosts where
a single run can swing by tens of percent. Improvements always pass. `check`
exits `1` only when a metric lands in the fail band; `warn` still exits `0` but
is printed in the table. A skipped metric (no `dist/`, or no baseline value) is
never a pass or a fail.

## Baseline

`docs/validation/efficiency-baseline.json` is the committed baseline,
generated with:

```sh
node scripts/efficiency.mjs measure
```

It is **host-dependent**: the same checkout on an idle machine and on a loaded
2-core box can differ by more than the fail band. The file records the host
snapshot and the load average next to each metric for exactly that reason.
Treat a comparison as meaningful only on a similar machine class, and refresh
deliberately (`check --update`, or `measure`) after an intentional change or a
move to different hardware. Re-running `check` a couple of times before acting
on a fail is reasonable on a noisy host; silently editing the baseline is not.

`check --from <file>` compares against a recorded measurement set instead of
measuring, which is what the tests use to keep the report deterministic.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | pass, or warn only |
| `1` | a metric is in the fail band, the baseline is missing/corrupted, or a measurement command failed |
| `2` | usage error |

## Notes

- `eslint` ignores `scripts/**/*.mjs`, so this script is covered by its tests,
  not by `npm run lint`.
- Peak RSS needs GNU `time` (`%M`); on platforms without it the metric is
  skipped with a reason while wall time is still measured with `hrtime`.
