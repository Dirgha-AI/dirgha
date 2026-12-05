# quantum-grover

Grover search over N=16 items with exactly one marked item. A program prints
{"k": <iterations>}. The sealed evaluator computes the exact success
probability p(k) = sin^2((2k+1) * theta), theta = arcsin(1/sqrt(16)).
Maximize p. Baseline uses k=1. (Local mirror of the lefttosolve.com model:
exact statement, machine checker decides, receipt is the proof.)
