# h2o-evidence

Produce the H2O/STO-3G quantum evidence values: CCSD total energy, JW Pauli
term count, qubitization walk T-count per query, estimated total T-count at
chemical accuracy (epsilon = 1.6 mHa), and Azure-QDK physical qubit estimate.
A program prints one JSON object with those fields. The sealed evaluator
scores closeness to the pinned reference values derived from the committed
artifacts in examples/quantum-pack/ (quantum-baseline.json, evidence.json).
Reference parameters score 1.0.
