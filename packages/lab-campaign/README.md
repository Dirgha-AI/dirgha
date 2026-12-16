# Dirgha Lab campaigns

`runCampaign` closes the optimization loop:

1. validate the objective and budgets;
2. propose an experiment with a deterministic policy;
3. execute the injected instrument;
4. validate and record the result;
5. update the best-so-far;
6. stop on target, experiment budget, cost budget, wallclock, proposer failure or instrument failure;
7. seal campaign evidence and a reproducibility manifest.

Policies are provided by `@dirgha/lab-optimize`; benchmark objectives and comparisons are provided by `@dirgha/lab-bench`. The campaign package never contacts hardware directly.
