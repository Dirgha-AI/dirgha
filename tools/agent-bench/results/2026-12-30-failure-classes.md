# Failure classification — SANC-654 first fleet pass (2026-12-30)

Suite: `tools/agent-bench` — 16 baseline tasks + 2 hardening tasks
(`coldstart-first-run`, `lh-receipts-60`) × 3 free model arms = **54 runs**
on 6 InstaBox worker boxes (`sanc654-f1` … `sanc654-f6`, 4 vCPU / 8 GB each).
CLI: `@dirgha/code` 2.2.10 built from main `1b35d7f0`.

## Scoreboard

| arm | model / route | passes | pass rate | avg wall s | avg turns | max_turns exits |
|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash` | `deepseek/deepseek-v4.1-flash`, StepFun plan | 17/18 | 94% | 40.3 | 7.9 | 0 |
| `step-3.7-flash` | `deepseek/step-3.7-flash`, StepFun plan | 15/18 | 83% | 45.8 | 9.2 | 4 |
| `nemotron-3.5-lightning` | `nvidia/nemotron-3.5-lightning:free`, OpenRouter | 14/18 | 78% | 90.6 | 8.3 | 3 |

**46 / 54 pass (85%).** All three arms passed 4/4 audit tasks, 1/1 cold-start
and 1/1 long-horizon (60-row receipt task); the spread is in `test` (2–3/4),
`multi` (3–4/4) and `fix` (3–4/4).

## Model failure classes (8 failures)

| class | runs | tasks | what happened |
|---|---|---|---|
| `missing_deliverable` | 3 | nemotron/test-orch-schedule, deepseek/test-orch-schedule, nemotron/test-competitor-names | agent never wrote the required `agent-test.mjs` before ending the turn |
| `weak_agent_test` | 2 | step/test-orch-schedule, step/test-competitor-names | agent's test failed on the original source (oracle rejects a test that is red before the change) |
| `incomplete_fix_budget_exhausted` | 2 | step/multi-names-count-matches, nemotron/fix-competitor-names | hit `--max-turns` with visible tests still red |
| `timeout` | 1 | nemotron/multi-names-count-matches | exceeded the 300 s per-run cap |

## Product-layer defects observed in the same runs

- **stopReason inversion (exit 75 with a complete answer):** 2 runs —
  step/test-orch-schedule (1,567 chars of final text) and
  step/test-competitor-names (454 chars) exited 75 / `max_turns` after writing
  a final answer. Callers trusting the exit code classify a usable result as a
  failure. Ticket: existing #619 class; the benchmark row `failure` field
  tags these `max_turns_exit75` and the summary counts them separately.
- **Tool errors (51 across 54 runs):** shell ×19, fs_edit ×3, fs_read ×3,
  fs_ls ×2 (the remainder are test-command exits inside `shell`). No
  `search_grep` ENOTDIR errors in this pass.
- **Session persistence (0/54 headless runs):** duplicate/order violations
  are invisible in the headless path; they are covered deterministically by
  the zero-cost `hardening.mjs` case below.

## Deterministic contract suite (zero model cost)

`tools/agent-bench/hardening.mjs` against the same build, pre-fix vs after the
four fix merges.

| scenario | pre-fix | after fixes | audit defect |
|---|---|---|---|
| cold-start | PASS | PASS | — |
| long-horizon-60 | PASS (61 turns, 121 messages, 0 dup) | PASS | — |
| resume-no-duplicate | FAIL (duplicate messages on resume) | PASS | D1 duplicate turn persistence |
| session-append-order | FAIL (concurrent appends out of order) | PASS | D2 session append race |
| timeout-retry-not-aborted | FAIL (exit 3, 1 attempt) | PASS | D4 provider timeout misclassified as cancel |
| stall-retry-not-fatal | FAIL (exit 3, 1 attempt) | PASS | D4 byte stall fatal |

## Infrastructure note (first-pass correction)

Fresh `agent-browser` boxes had no Python `pytest`, so the three pytest-oracle
tasks (`fix-git-hunk`, `test-git-hunk`, `multi-git-hunk-summary`) failed on all
three arms (9 false failures). After installing `pytest 9.2.0`
(`pip3 install --break-system-packages pytest`) the 9 affected units were
re-run and all passed; the scoreboard above is the corrected 54-run merged
result. Every worker box still had the same Node 22.23.5 / npm 10.9.9 runtime.

## Raw data

- `tools/agent-bench/results/2026-12-30-fleet-cli.jsonl` — 54 rows
- `tools/agent-bench/results/2026-12-30-fleet-summary.md` — tables above
- `tools/agent-bench/results/2026-12-30-fleet-scoreboard.json` — per-task model + config
- `tools/agent-bench/results/2026-12-30-hardening-baseline.json` — pre-fix contract suite
