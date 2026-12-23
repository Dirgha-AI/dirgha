"""Dirgha Science Labs: sovereign sandbox execution for evidence synthesis.

Subpackage containing the Labs execution layer (JobSpec contracts, placement
policy, sandbox providers/scheduler, trust receipts, experiment lifecycle,
molecule/synthetic pipelines) plus the vendored Context Desk engine
(`contextdesk/`, Apache-2.0, originally sancho-personal-lab) that performs
whole-corpus Savant evidence reads with deterministic citation verification.

Core `dirgha_science` remains stdlib-only; Labs extras (pydantic,
cryptography) are declared under the `labs` optional-dependencies extra and
imported lazily where the host lacks them.
"""
