# Dirgha Science Kit

**Verifiable autonomous research.** Sealed evaluators, hash-chained signed run
envelopes, and evidence packs a third party can check offline — no trust in the runner.

Status: **P0** (spec + core primitives + conformance tests). Agent loop lands in P1.
Design: `docs/SPEC.md` · Roadmap: `../FINAL-SPEC-ROADMAP.md` · License: Apache-2.0.

## Quickstart (stdlib only, Python ≥3.11)

```bash
# from this directory
python -m science_kit.cli conformance examples/circpack-mini
python -m science_kit.cli run examples/circpack-mini --out runs --key-file key.bin
python -m science_kit.cli verify runs/circpack-mini/<run_id> --key-file key.bin
python -m science_kit.cli pack examples/quantum-pack/evidence-input.json --into runs/circpack-mini/<run_id>
python -m science_kit.cli paper runs/circpack-mini/<run_id>
python -m unittest discover -s tests -v
```

## Layout

- `science_kit/task.py` — task contract, evaluator seal (hash), conformance (baseline passes, broken fails)
- `science_kit/envelope.py` — run envelope, hash-chained events, signed receipt, offline verify
- `science_kit/evidence.py` — VeriQ evidence-pack schema + validation
- `science_kit/cli.py` — `init / conformance / run / verify / pack / paper`
- `examples/` — `circpack-mini` (deterministic CPU task), `quantum-pack` (fixture evidence pack)

## Integration path

Ships first as a standalone package; integrates into Dirgha as the `dirgha science`
subcommand (`packages/science-kit` in the monorepo) with Lokahi budget/policy gates,
Arniko scanning, control-plane runs/artifacts, and a desktop Science view. Adapters import
Sakana Agentic-Scientist v3 tasks and export Metriq-compatible records; no fork of their agents.

Security note: evaluators execute local code. Run only trusted tasks; sandboxing and
policy gates arrive with the Dirgha integration (P2). Dev receipt scheme is HMAC-SHA256;
Ed25519 signing is planned before any public release.
