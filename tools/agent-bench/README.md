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

## Suite v2 — hardening tasks, contract suite, fleet sharding

The 16 baseline tasks stay the regression floor. The release suite adds:

| file | what it adds |
|---|---|
| `tasks-hardening.jsonl` | 2 real-model tasks: `coldstart-first-run` (fresh README-less HOME, write two notes) and `lh-receipts-60` (60 per-row receipt files + manifest, `--max-turns 70`) |
| `hardening.mjs` | 6 deterministic, zero-cost contract scenarios against a loopback mock SSE provider: cold-start, 60-turn long-horizon, resume-no-duplicate, timeout-retry, stall-retry, session-append-order |
| `contract.mjs` | session inspection (duplicate turns, tool-result ordering), canonical hashing, per-run receipts, cost accounting |
| `fleet.mjs` | `plan` shards task×arm units across worker boxes; `merge` combines shard results into one scoreboard |
| `catalogue.json` | public benchmark coverage map with pinned versions, licences and integration status |
| `summarize.mjs` | markdown summary + JSON scoreboard from result rows |

### Contract suite (zero model spend)

```bash
npm run build
node tools/agent-bench/hardening.mjs \
  --bin "node $PWD/bin/dirgha.mjs" \
  --out results/hardening.json --receipts receipts/
# subset: --only cold,long,resume,timeout,stall,append
```

Every scenario starts its own isolated `HOME` (sessions, cost ledger, audit log)
and its own loopback mock server; no keys or network are needed for the core
scenarios. The suite maps 1:1 to the SANC-640 audit defects:

| scenario | audit defect | pass condition |
|---|---|---|
| `cold-start` | — | fresh HOME, exit 0, files written, session persisted, first event recorded |
| `long-horizon-60` | — | 60 tool turns, exit 0, ordered session, 0 duplicate messages |
| `resume-no-duplicate` | D1 duplicate turn persistence | resume grows the session without duplicated messages or tool results |
| `session-append-order` | D2 session append race | 60 concurrent appends land on disk in call order |
| `timeout-retry-not-aborted` | D4 timeout misclassified as cancel | one silent request → retried → status ok, not aborted |
| `stall-retry-not-fatal` | D4 byte-stall fatal | a 32 s wait on the first attempt → retry → status ok |

### Fleet sharding, receipts and cost

```bash
# one shard file per worker box
node tools/agent-bench/fleet.mjs plan \
  --tasks tasks.jsonl --arms arms.json --shards 6 --out shards/

# on each worker box (one shard each)
node tools/agent-bench/bench.mjs --tasks-file tasks.jsonl --units shard.jsonl \
  --arms arms.json --bin dirgha --out results/shard.jsonl \
  --receipts receipts/ --runs-dir runs/

# back on the aggregator
node tools/agent-bench/fleet.mjs merge --results results/ \
  --out results/summary.md --scoreboard results/scoreboard.json
```

Each row carries `run_id`, `bin_sha256`, `config_hash`, `stream_sha256`,
`session_sha256`, token counts, `cost_usd`, and session invariants; each run
writes a canonical receipt JSON (`receipt_sha256`) in `--receipts`. The
scoreboard is one row per (task, arm, model, provider, base URL).

### Public benchmark catalogue

`catalogue.json` records the public benchmarks the suite tracks and their
pinned versions/licences: Terminal-Bench 2.0 / 2.1 (Apache-2.0, Harbor 0.32.0),
SWE-bench Verified / Lite / Multimodal (MIT), SciCode, tau-bench / tau2-bench
(MIT), AgentBench (Apache-2.0), OSWorld (Apache-2.0, external Savvy driver),
WebArena (Apache-2.0) and GAIA (no licence declared, gated — catalogued only).
Use `jq '.benchmarks[] | {id, status, licence}' catalogue.json` to list them.
