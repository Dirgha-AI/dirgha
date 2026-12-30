# Agent eval harness for the CLI verbs

A short, offline two-arm harness that measures whether telling an agent about
the new Dirgha CLI verbs (`dirgha call --fresh`, `dirgha review`, `dirgha db
plan`) helps it finish three small tasks with fewer tokens.

Methodology (adapted from moskito's evals):

- two arms per task: `verbs` (prompt names the verb) and `baseline` (no mention);
- hidden graders in `graders.py` that only read the `answer.json` the task asks for;
- graders are validated against known-good and known-bad answers before any run;
- token counts come from `transcript.json` (`{"total_tokens": N}`) in each trial
  working directory when the agent writes one;
- `n` trials per cell, reported per arm as pass rate and median tokens.

Run the grader validation (no agent, no network):

```bash
python3 bench/agent-evals/harness.py --validate-graders
```

Run the eval with an agent command template (`{cwd}` and `{prompt}` are
substituted):

```bash
python3 bench/agent-evals/harness.py \
  --agent-cmd 'my-agent --cwd {cwd} {prompt}' --trials 5 --out eval-result.json
```

Each trial runs in its own temporary directory. Passing `--agent-cmd` is the
caller's choice; the harness itself makes no network calls and spends nothing.
