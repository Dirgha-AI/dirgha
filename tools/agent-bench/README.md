# agent-bench — the repeatable real-task benchmark for Dirgha CLI and Desktop

A deterministic task suite taken from this repository and from the published
`@dirgha/code` 2.2.9 build, run through the Dirgha CLI headless surface
(`dirgha run --output-format stream-json`) and through Dirgha Desktop on Linux
(Xvfb + xdotool + screenshots), across three free model routes. Every task has
a machine-checkable pass/fail oracle — there is no LLM judge.

## Task suite (`tasks.jsonl`, 16 tasks)

| kind | count | what the agent gets | oracle |
|---|---|---|---|
| `audit` | 4 | a real published `@dirgha/code@2.2.9` dist file with a known defect | `finding.txt` must cite `file:line` inside the pre-written answer range |
| `fix` | 4 | a real repo module with one planted bug + its real test file | visible test passes, test file unchanged, hidden extra test passes |
| `test` | 4 | a real repo module, no test file | agent's test passes on the original and kills ≥2 of 3 pre-authored source mutants |
| `multi` | 4 | `SPEC.md` + a real module + its real test file | both files changed, existing tests pass, hidden test for the new function passes |

Sources: `scripts/orch-schedule.mjs`, `scripts/release/check-competitor-names.mjs`,
`scripts/module-manifest-check.mjs`, `app_server/git_hunk.py` (and their tests)
at commit `e32243a`, plus `dist/kernel/agent-loop.js`, `dist/tools/shell.js`,
`dist/tools/search-grep.js`, `dist/cli/headless-run.js` from `@dirgha/code@2.2.9`.

The four audit answer keys are the real defects fixed by Dirgha-AI/dirgha#619 and
#622: stopReason inversion on the last allowed turn, relative `cwd` escape false
positive in `shell`, `search_grep` file-path-as-cwd (`spawn ENOTDIR`), and the
headless runner not passing the session store to the agent loop.

## Model arms (`arms.json`)

| arm | model | route |
|---|---|---|
| `nemotron-3.5-lightning` | `nvidia/nemotron-3.5-lightning:free` | OpenRouter (key from `OPENROUTER_API_KEY`) |
| `deepseek-v4.1-flash` | `deepseek/deepseek-v4.1-flash` | StepFun plan, via the CLI's `DEEPSEEK_BASE_URL` override (key from `DEEPSEEK_API_KEY`) |
| `step-3.7-flash` | `deepseek/step-3.7-flash` | StepFun plan, same route |

The StepFun arms use the CLI's only custom-base-URL hook (`deepseek` provider +
`DEEPSEEK_BASE_URL`); the provider registry has no generic custom provider, so
both models are addressed through the `deepseek/` prefix. Keys are read from
the environment only.

## Run it

```bash
export PATH="$HOME/.npm-global/bin:$PATH"
export OPENROUTER_API_KEY=... DEEPSEEK_API_KEY=...
node tools/agent-bench/bench.mjs \
  --out tools/agent-bench/results/cli.jsonl \
  --summary tools/agent-bench/results/summary.md \
  --timeout 300 --repeat 1
# subset: --tasks audit-stopreason-inversion,fix-git-hunk
```

Outputs: one JSONL row per (arm, task, repeat) with pass/fail, oracle reason,
exit code, run status/stopReason, turns, tool calls, tool errors (by tool),
tokens, wall seconds, crash/timeout flags; plus a markdown summary with pass
rates per model, per kind and per task, failure categories and contract
anomalies.

Desktop surface (`desktop.mjs`): with Dirgha Desktop 2.2.9 running on
`DISPLAY` and a trusted workspace folder open, it resets that folder to each
task fixture, starts a New Session, types the prompt, sends it, polls the same
oracle and screenshots the result.

```bash
DISPLAY=:95 node tools/agent-bench/desktop.mjs \
  --workspace ~/.capy/work/agent-bench-desktop-ws --shots ./shots --out results/desktop.jsonl \
  fix-orch-schedule,fix-git-hunk,test-git-hunk,multi-git-hunk-summary,multi-orch-conflict-count
```

## First results (2026-12-30, 1 repeat, free routes)

- CLI, 48 runs: `deepseek-v4.1-flash` 16/16 (100%), `step-3.7-flash` 14/16
  (88%), `nemotron-3.5-lightning` 13/16 (81%).
- All 4 audit tasks passed on all 3 arms; all 4 fix tasks passed on all 3 arms.
- Failures concentrate in `test` (weak agent tests that do not fail on the
  original or kill fewer than 2 mutants) and one nemotron timeout.
- Contract anomalies seen live: one `exit 75 / max_turns` run whose answer was
  complete (stopReason inversion), two `status ok, exit 0` runs with empty text.
- Token usage is reported only for the OpenRouter arm; the StepFun arms record
  0 tokens because the OpenAI-compatible endpoint reports no usage.

Raw rows: `results/2026-12-30-cli.jsonl`; summary: `results/2026-12-30-summary.md`.
