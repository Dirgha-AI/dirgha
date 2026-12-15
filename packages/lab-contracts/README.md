# Dirgha Lab contracts

Frozen wire contracts for the Dirgha Lab foundation.

| Contract | Schema ID | Purpose |
|---|---|---|
| Protocol | `dirgha.lab.protocol/1` | Versioned steps, parameters, hazards and stop conditions |
| Experiment | `dirgha.lab.experiment/1` | Hypothesis, protocol hash, samples, instruments, budget and approvals |
| Observation | `dirgha.lab.observation/1` | Measurement, units, raw artifact, QC and real/simulated provenance |
| Outcome | `dirgha.lab.outcome/1` | Terminal result, reason, artifacts and stop reason |
| Capability | `dirgha.lab-capability/1` | Instrument actions, effects, risk, limits, health and provenance |

The JSON Schemas in `schemas/` are canonical. `src/index.ts` mirrors them with TypeScript types and structural validators. A valid document is not necessarily safe or scientifically correct; policy, compilation, simulation and approval remain separate gates.

Physical actions must declare at least moderate risk. Every observation must identify its raw artifact and whether it came from real hardware or simulation.
