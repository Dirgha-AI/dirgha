# Agent bench — fleet scoreboard

Runs: 54 · tasks: 18 · arms: 3 · generated 2026-12-30T10:36:51.206Z

## Pass rate per model

| model | passes | runs | pass rate | avg wall s | avg turns | tool errors | crashes | max_turns exits | tokens in | tokens out | cost USD |
|---|---|---|---|---|---|---|---|---|---|---|---|
| nemotron-3.5-lightning | 14 | 18 | 78% | 90.6 | 8.3 | 24 | 0 | 3 | 1313594 | 82131 | 0.0000 |
| deepseek-v4.1-flash | 17 | 18 | 94% | 40.3 | 7.9 | 7 | 0 | 0 | 928484 | 52861 | 0.0000 |
| step-3.7-flash | 15 | 18 | 83% | 45.8 | 9.2 | 28 | 0 | 4 | 1431108 | 79918 | 0.0000 |

## Pass rate per task kind

| kind | nemotron-3.5-lightning | deepseek-v4.1-flash | step-3.7-flash |
|---|---|---|---|
| audit | 4/4 | 4/4 | 4/4 |
| fix | 3/4 | 4/4 | 4/4 |
| test | 2/4 | 3/4 | 2/4 |
| multi | 3/4 | 4/4 | 3/4 |
| cold_start | 1/1 | 1/1 | 1/1 |
| long_horizon | 1/1 | 1/1 | 1/1 |

## Per-task scoreboard (model × config)

| task | kind | nemotron-3.5-lightning | deepseek-v4.1-flash | step-3.7-flash |
|---|---|---|---|---|
| audit-stopreason-inversion | audit | pass (5t) | pass (8t) | pass (10t) |
| audit-search-grep-file-path | audit | pass (2t) | pass (6t) | pass (3t) |
| fix-orch-schedule | fix | pass (6t) | pass (7t) | pass (5t) |
| fix-git-hunk | fix | pass (11t) | pass (9t) | pass (9t) |
| test-orch-schedule | test | FAIL (oracle_fail) | FAIL (exit_3) | FAIL (max_turns_exit75) |
| test-git-hunk | test | pass (14t) | pass (11t) | pass (13t) |
| multi-git-hunk-summary | multi | pass (14t) | pass (14t) | pass (9t) |
| multi-names-count-matches | multi | FAIL (timeout) | pass (8t) | FAIL (max_turns_exit75) |
| coldstart-first-run | cold_start | pass (3t) | pass (4t) | pass (2t) |
| audit-shell-cwd-escape | audit | pass (5t) | pass (7t) | pass (5t) |
| audit-headless-session-persist | audit | pass (8t) | pass (8t) | pass (14t) |
| fix-competitor-names | fix | FAIL (max_turns_exit75) | pass (7t) | pass (6t) |
| fix-module-manifest | fix | pass (9t) | pass (6t) | pass (7t) |
| test-competitor-names | test | FAIL (oracle_fail) | pass (11t) | FAIL (max_turns_exit75) |
| test-module-manifest | test | pass (14t) | pass (9t) | pass (14t) |
| multi-orch-conflict-count | multi | pass (11t) | pass (9t) | pass (7t) |
| multi-manifest-summary | multi | pass (10t) | pass (8t) | pass (7t) |
| lh-receipts-60 | long_horizon | pass (8t) | pass (8t) | pass (11t) |

## Failure categories

| category | count | tasks |
|---|---|---|
| max_turns_exit75 | 4 | step-3.7-flash/test-orch-schedule, step-3.7-flash/multi-names-count-matches, nemotron-3.5-lightning/fix-competitor-names, step-3.7-flash/test-competitor-names |
| oracle_fail | 2 | nemotron-3.5-lightning/test-orch-schedule, nemotron-3.5-lightning/test-competitor-names |
| timeout | 1 | nemotron-3.5-lightning/multi-names-count-matches |
| exit_3 | 1 | deepseek-v4.1-flash/test-orch-schedule |

## Contract anomalies observed

- stopReason inversion (answer present but exit 75 / max_turns): 2 runs
- empty success (status ok, exit 0, no answer text): 0 runs
- session message duplication: 0 runs
- session order violations: 0 runs
- runs ending aborted: 0 runs
- crashes (signal/SIGABRT): 0 runs
- timeouts: 1 runs
