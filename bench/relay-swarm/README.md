# Relay benchmark harness (deterministic self-test)

This directory holds the offline, deterministic self-test for the relay loop:
evaluators and scripted agent policies. It is a **mechanism test**, not a model
benchmark.

## Files

- `eval-number.mjs` — minimal host evaluator used by control-plane relay and
  runner tests: reads the artifact file, parses a finite number, prints
  `{"ok":true,"score":n}` or `{"ok":false,"error":"..."}`.
- `eval-score.mjs` — bumpy numeric landscape for the solo-vs-relay self-test.
  Artifact is JSON `{"x": number, "idea": string}`; each `idea` is a separate
  quadratic basin with its own ceiling and local optimum (minimize; seed
  `{"x":95,"idea":"grid_search"}` scores 206.5; best known is `hybrid` at 52,
  score 2.0).
- `policies.mjs` — scripted, seeded agent policies. Relay legs inherit only
  the best artifact and either jump to a different idea basin or locally refine
  the inherited idea. The solo arm is a single long-running invocation that
  keeps its initial idea and only local-tweaks `x` (lock-in).

## Running

```sh
node --test packages/control-plane/test/relay-benchmark.test.ts
```

The test boots the real control plane over HTTP, drives the real relay loop
and `DurableRunner` with `MockExecutor` scripted policies for both arms over six
seeds (6 legs / 60 cents budget each), uses the real host evaluator
(`eval-score.mjs`), prints the deterministic summary and writes the evidence
JSON to `surface-excellence/evidence/relay-bench-2026-12-19.json` on Windows
(or a temp directory on other platforms; set `DIRGHA_RELAY_EVIDENCE_DIR` to
override).

## Honest limitations

- The agents are deterministic scripts, not language models. The policies
  encode the lock-in mechanism (solo stays in its initial idea basin; relay
  legs may switch basins with a clean brief) rather than measuring whether a
  real model exhibits it.
- n = 6 seeds with a fixed synthetic landscape; no statistical claim and no
  comparison to third-party numbers.
- This proves the relay control-plane path (clean workspace, artifact-only
  handoff, host-side evaluator, promotion/rejection, budget/max-leg caps,
  auto-advance) changes outcomes against a locked-in solo on the scripted task.
- A real model comparison requires a pre-registered pilot with TokenRouter
  models and its own evidence directory; do not cite this self-test as a model
  result.
