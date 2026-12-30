# Agent eval harness for the CLI verbs

A short, offline two-arm harness that measures whether telling an agent about
the new Dirgha CLI verbs (`dirgha call --fresh`, `dirgha review <patch>`,
`dirgha db plan`) helps it finish three small tasks with fewer tokens.

Methodology (adapted from moskito's evals):

- two arms per task: `verbs` (prompt names the verb) and `baseline` (no mention);
- every trial is seeded with its fixture (`change.patch` in a minimal git repo,
  `migrations/0001_init.sql`) and gets `DIRGHA_CLI` pointing at the repo CLI;
- hidden graders in `graders.py` only read the `answer.json` the task asks for;
- graders are validated against several known-good and known-bad answers before
  any run;
- token counts come from `transcript.json` (`{"total_tokens": N}`) in each trial
  working directory when the agent writes one; the summary reports how many
  trials reported tokens next to the median;
- `n` trials per cell, reported per arm as pass rate and median tokens.

Prerequisites: a checkout that includes the verbs (`dirgha#688` for `db`,
`dirgha#700`/`#710` for the control plane and `call`/`review`), `npm run build`
for the launcher, and `cargo build --release -p native-host` for `dirgha db
plan`. The harness runs a preflight (`dirgha call --help`) and refuses to start
when the verbs are missing. Run the grader validation (no agent, no network):

```bash
python3 bench/agent-evals/harness.py --validate-graders
```

Run the eval with an agent command template (`{cwd}`, `{prompt}` and `{cli}`
are substituted):

```bash
python3 bench/agent-evals/harness.py \
  --agent-cmd 'my-agent --cwd {cwd} {prompt}' --trials 5 --out eval-result.json
```

Each trial runs in its own temporary directory. Passing `--agent-cmd` is the
caller's choice; the harness itself makes no network calls and spends nothing.
