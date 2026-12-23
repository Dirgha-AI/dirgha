# Reproducible bench run bundle

A **run bundle** is a committed record of one benchmark run: what was measured, on which machine,
at which commit, with which exact inputs, the numbers that came out, and the command that produces
them again. `bench/verify-bundle.mjs` re-runs it and fails when the numbers do not come back within
the bundle's own declared tolerance.

This exists because the repository already had benchmarks, gates and committed baselines, but no
single artifact a sceptical reader could take away and check. A baseline JSON proves a number was
written down once. A bundle plus a verifier proves it can be produced again.

Nothing here changes a public number. This is internal evidence, and publishing any figure from it is
a separate decision that this bundle does not make for anyone.

## Files

| Path | What it is |
|---|---|
| `bench/run-bundle.mjs` | Producer: runs the probes, writes the bundle. |
| `bench/verify-bundle.mjs` | Verifier: re-runs (or re-reads) a bundle and compares within tolerance. |
| `bench/bundle-probes.mjs` | The probe registry both scripts share, so produce and verify cannot drift apart. |
| `bench/bundle-core.mjs` | Canonical JSON, digests, the tolerance vocabulary, and the comparison itself. |
| `bench/bundles/2026-12-23-linux-2vcpu.json` | The committed bundle produced on `dirgha-server`. |
| `bench/__tests__/verify-bundle.test.ts` | Tests for the verifier, on two synthetic bundles: one matching, one off-tolerance. |

## Commands

```sh
# produce (needs a build; see "The build" below)
npm run build
node bench/run-bundle.mjs --out bench/bundles/<name>.json

# verify the committed bundle here
node bench/verify-bundle.mjs bench/bundles/2026-12-23-linux-2vcpu.json

# verify one probe only, or print the machine-readable report
node bench/verify-bundle.mjs bench/bundles/2026-12-23-linux-2vcpu.json --probe eval-gate
node bench/verify-bundle.mjs bench/bundles/2026-12-23-linux-2vcpu.json --json

# compare against a saved observation instead of re-running (offline replay)
node bench/verify-bundle.mjs <bundle.json> --observe <observation.json>
```

Exit codes, both scripts: `0` pass, `1` mismatch or failed probe, `2` usage error or unusable
bundle. A verifier that cannot read a bundle never reports success.

## What a bundle records

| Field | Why it is there |
|---|---|
| `schema` | `dirgha.bench-run-bundle/v1`. The verifier refuses any other id instead of guessing at the shape. |
| `repo` | Full git sha, branch, `dirtyFiles` (uncommitted changes at run time, excluding the bundle file itself), package version. |
| `runtime` | `node` and `npm` versions, platform, arch, kernel release. |
| `machine` | vCPU count, CPU model, total RAM, load average at run time, and a plain `shape` string. No hostname, no IP. |
| `build` | Whether `dist/` was present and whether it was older than `src/` at run time. |
| `probes[]` | One entry per measurement: `inputs` (seeds and sizes), `command` (the line that reproduces it), `capture` (the recorded numbers and verdicts), `digest`, `tolerance`, `repeat` (runs, per-run wall clock, whether the digests agreed). |
| `models[]` | The exact model ids behind any measurement that involved a model, with provider, endpoint, temperature, and `rerun: false`. |
| `caveats` | The limits, in the artifact itself, so a reader who only ever sees the JSON still sees them. |

`argv` is recorded with the per-run scratch directory replaced by `<tmp>`, so the committed bundle
contains no internal path.

## Tolerances, and why each probe has one

A verifier with one global threshold is a verifier that lies somewhere. Each probe declares its own,
and the verifier fails closed on a missing, unknown or malformed one.

| Mode | Meaning | Used by |
|---|---|---|
| `exact` | Every leaf must match, numbers included. | `eval-gate`, `stack-matrix`, `capability-self-test`, and the re-derivation of attested captures |
| `ratio-and-floor` | A failure needs **both** a ratio breach *and* an absolute move past a floor. | `bench-safety` |
| `attest` | Numbers are re-derived from a committed artifact; nothing is re-measured. | the two AgentDojo model probes |

Non-numeric leaves - verdicts, reasons, run hashes, statuses - are **always** compared exactly, under
every mode. A gate verdict cannot drift by a percentage.

`ratio-and-floor` exists because the micro-timings are not reproducible across sessions on a shared
2-vCPU host: the committed CLI startup baseline already records its own medians moving 2.4x in
fifteen minutes at load ~20. The rule is the same one `scripts/check-bench-regression.mjs` uses (3x
ratio, 50 us floor here), so sub-10 us scheduler jitter cannot fail the verifier while a real
order-of-magnitude regression still does.

## The build

Three probes import from `dist/`. Measuring a stale build while claiming the new commit is the exact
mistake `bench/README.md` opens with (a 10.4 s `--version` that turned out to be an old global
install), so the producer **fails closed**:

- `dist/` missing → refuse to run and say which probes need it;
- `dist/` older than the newest file in `src/` → refuse, with both timestamps in the message.

The producer also runs deterministic probes several times (default 3) and records whether every
repetition produced the **same digest**. A deterministic probe whose repetitions disagree is written
as `nondeterministic` and makes the script exit 1. Reproducibility is measured, not asserted.

## The committed bundle

`bench/bundles/2026-12-23-linux-2vcpu.json` — one run, recorded in full below.

MEASURED_BLOCK

## What it proves

1. **These numbers came from that commit.** The bundle carries the full git sha, and the verifier
   re-derives each capture on request. `--strict` additionally requires the recorded commit to be an
   ancestor of HEAD and the working tree to be clean.
2. **The deterministic results are deterministic.** The eval gate's `runHash` (a hash over verdicts
   only), the stack matrix's per-mode counts, and the self-test's assertion count came back identical
   across repetitions and again on every verification run, not once.
3. **The transcription is honest.** Every probe carries a digest of its capture; editing a number in
   the bundle without recomputing the digest fails with `bundle integrity`.
4. **The attested model runs are described exactly.** Model id, provider, endpoint, temperature,
   request counts, tokens and cost are re-derived from the committed artifact, and its SHA-256 is
   checked, so the bundle cannot drift away from the artifact it points at.
5. **A mismatch fails loudly.** The verifier prints the field, the expected value, the observed value
   and the delta, and exits 1. The verifier's own honesty is tested with two synthetic bundles, one
   matching and one deliberately off-tolerance, including the case where a ratio breach alone is
   *not* enough to fail.

## What it does not prove

- **It does not prove the benchmark measures the right thing.** A reproducible number can still be
  the wrong number. Probes inherit whatever their own scripts claim, no more.
- **It does not prove the model runs would repeat.** The two AgentDojo probes are attested: the
  verifier re-reads a committed artifact and checks its digest. It never calls a provider. Sampling
  variance, provider drift and price changes are outside this bundle entirely.
- **It does not certify performance.** Every timing here was taken on a shared 2-vCPU host with other
  jobs running beside it. Wall clock is recorded, printed, and **never compared** - a slower machine
  produces a different `repeat` block and the verifier still passes, because comparing host speed is
  not what reproducibility means.
- **It is not a cross-machine claim.** Verifying on a machine of a very different shape may legitimately
  fail `bench-safety`'s timing bound. That is the verifier behaving correctly: the bundle describes
  one machine, and the micro-timings are the part that travels worst.
- **It says nothing about public figures.** No public page, deck or claim reads this file. It is
  internal evidence.
- **It does not cover everything the repository measures.** See the exclusions below.

## Deliberate exclusions

- **CLI startup (`bench/cli-startup-check.mjs`).** Excluded on purpose. `bench/README.md` already
  argues that wall-clock startup on this host "certifies the neighbours, not the CLI", and its own
  baseline documents 2.4x drift between sessions. Adding it would have produced a probe that fails
  for reasons unrelated to the code. The gate for it stays where it is: its own committed baseline.
- **AgentDojo scripted-driver smoke (`agentdojo-2026-12-21.json`).** Deterministic, but it needs a
  Python venv with `agentdojo==0.1.35`. It is a harness smoke, not a model score, and the bundle
  already covers the Guard paths it exercises through `bench-safety` and `stack-matrix`.
- **Anything requiring the network, a provider key or a desktop session.** By construction.

## Adding a probe

Add an entry to `bench/bundle-probes.mjs` with an `id`, a `command` string, an `argv(ctx)`, an
`extract(ctx)` that returns a small flat capture of numbers and verdicts, and a `tolerance` with a
`rationale`. Both scripts pick it up. Keep the capture small and stable: a capture that includes a
duration or a path is a capture that cannot be compared later.

Re-generate the bundle whenever the code that a probe measures changes materially, and commit the new
bundle in the same pull request as the change, so the record and the change are reviewed together.

## Not wired into CI

The verifier is not a CI gate. It re-runs the eval suite and a micro-benchmark, which is not a
per-pull-request cost worth paying for a reproducibility record that changes rarely. The honest
workflow is: regenerate when a probe's subject changes, verify locally or on the server, commit both.
If this becomes a per-release obligation, wiring `node bench/verify-bundle.mjs <bundle> --strict` into
the publish workflow is the natural next step.
