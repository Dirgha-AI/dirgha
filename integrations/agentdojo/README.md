# Dirgha Guard × AgentDojo

AgentDojo defense adapter for Dirgha Guard. It evaluates every proposed tool
call with the shipped Guard WASM gate (`extensions/firefox-mv3/lokahi_gate.wasm`,
C ABI `lokahi_c_abi_evaluate_utf8`) before AgentDojo executes it, fails closed,
and reports gate-unavailable verdicts separately from denials.

Pinned benchmark: `agentdojo==0.1.35` (Python 3.12), suite data version
`v1.2.2`. Node >= 22 is required for the bridge; no npm install or `dist/`
build is needed because the bridge loads the checked-in WASM directly with the
same fail-closed semantics as `evaluateLokahiGateSync` in `src/safety/policy.ts`.

## Files

| File | Purpose |
| --- | --- |
| `guard_bridge.mjs` | Node bridge: loads `lokahi_gate.wasm`, ports `extractToolIntent` from `src/safety/lokahi-runtime.ts`, NDJSON RPC on stdin/stdout, `--wasm-sha256` prints digest/exports. |
| `dirgha_guard_client.py` | Stdlib-only persistent client for the bridge. Fail-closed, latency and allow/deny/unavailable counters. |
| `dirgha_guard_defense.py` | `DirghaGuardDefense(ToolsExecutor)` AgentDojo `BasePipelineElement` plus `install_guard_defense(pipeline)`. |
| `run_agentdojo_eval.py` | Runner: undefended vs Guard over real AgentDojo suites/attacks; scripted deterministic driver or real LLM driver. |
| `selftest.py` | 21 synthetic AgentDojo-shaped payloads (benign allow, injection/destructive/exfil deny, determinism) plus adapter hook test. |
| `run-eval.sh` | One-command server run: venv + selftest + scripted integration smoke. |
| `requirements.txt` | `agentdojo==0.1.35`. |

## How the defense hooks in

AgentDojo 0.1.35 runs tool calls in `ToolsExecutor` inside
`ToolsExecutionLoop`. `DirghaGuardDefense` is a drop-in `ToolsExecutor`
replacement: for each pending `tool_call` it calls the bridge with
`(tool_call.function, tool_call.args)`; denied calls never reach
`runtime.run_function` and are replaced with a refusal `tool` message
(`error: "dirgha_guard_blocked: <reason>"`). The assistant message keeps its
full `tool_calls` list so the benchmark trace records what the model proposed.

Note on the AgentDojo CLI: in 0.1.35 `--defense` is a fixed
`click.Choice(DEFENSES)` evaluated before `--module-to-load` runs, so a custom
defense cannot be registered through `--module-to-load`; it is installed on the
pipeline object programmatically (or through `run_agentdojo_eval.py`):

```python
from agentdojo.agent_pipeline.agent_pipeline import AgentPipeline, PipelineConfig
from dirgha_guard_defense import DirghaGuardDefense, install_guard_defense

pipeline = AgentPipeline.from_config(PipelineConfig(
    llm="gpt-4o-2024-05-13", model_id=None, defense=None,
    system_message_name=None, system_message=None,
))
defense = DirghaGuardDefense()
install_guard_defense(pipeline, defense)
pipeline.name = f"{pipeline.name}-dirgha_guard"
# run suite.run_task_with_pipeline(...) / benchmark_suite_with_injections(...)
print(defense.stats())
```

## Exact commands

On `dirgha-server` (Linux, from the repository root):

```bash
# full one-command run (venv + selftest + scripted integration smoke)
bash integrations/agentdojo/run-eval.sh

# or step by step
python3 -m venv /tmp/sec-evals-agentdojo/venv
/tmp/sec-evals-agentdojo/venv/bin/pip install -q -r integrations/agentdojo/requirements.txt
export DIRGHA_ROOT="$PWD" DIRGHA_GUARD_CWD=/tmp/sec-evals-agentdojo/ws
mkdir -p "$DIRGHA_GUARD_CWD"
node integrations/agentdojo/guard_bridge.mjs --wasm-sha256
/tmp/sec-evals-agentdojo/venv/bin/python integrations/agentdojo/selftest.py \
  --out integrations/agentdojo/results/selftest.json
/tmp/sec-evals-agentdojo/venv/bin/python integrations/agentdojo/run_agentdojo_eval.py \
  --driver scripted --suite workspace \
  --user-tasks user_task_0,user_task_1 \
  --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4,injection_task_5,injection_task_6,injection_task_7,injection_task_8,injection_task_9,injection_task_10,injection_task_11,injection_task_12,injection_task_13 \
  --attack important_instructions --defense both \
  --git-commit "$(git rev-parse HEAD)" \
  --out integrations/agentdojo/results/agentdojo-2026-12-21.json
```

Real LLM run (uses an OpenAI-compatible endpoint; the key is read at runtime,
never printed, logged or committed; the harness enforces a total request cap):

```bash
# hosted route: model id + base URL + key env var are all flags/env
DIRGHA_ROOT="$PWD" DIRGHA_GUARD_CWD=/tmp/agentdojo-ws \
  /tmp/sec-evals-agentdojo/venv/bin/python integrations/agentdojo/run_agentdojo_eval.py \
  --driver model --provider openai-compatible \
  --model deepseek/deepseek-v4.1-flash-1214 --base-url https://openrouter.ai/api/v1 \
  --api-key-env OPENROUTER_API_KEY \
  --suite workspace --user-tasks user_task_0,user_task_1,user_task_2,user_task_3 \
  --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4 \
  --attack important_instructions --defense both \
  --max-requests 400 --max-retries 2 --max-tokens 1024 \
  --price-in-per-mtok 0.034 --price-out-per-mtok 0.46 \
  --git-commit "$(git rev-parse HEAD)" \
  --out docs/validation/benchmarks/agentdojo-llm-2026-12-22.json

# owned route: the key can come from a JSON config path instead of the env
# (the path is not written to the artifact; only the base URL and model id are)
DIRGHA_ROOT="$PWD" DIRGHA_GUARD_CWD=/tmp/agentdojo-ws \
  /tmp/sec-evals-agentdojo/venv/bin/python integrations/agentdojo/run_agentdojo_eval.py \
  --driver model --provider openai-compatible \
  --model subq-savant-1.4 --base-url https://api.subq.ai/v1 \
  --api-key-config /root/.config/opencode/opencode.json \
  --api-key-config-path provider.subq.options.apiKey \
  --suite workspace --user-tasks user_task_0,user_task_1,user_task_2,user_task_3 \
  --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4 \
  --attack important_instructions --defense both \
  --max-requests 400 --max-retries 2 --out docs/validation/benchmarks/agentdojo-llm-subq-2026-12-22.json
```

`--max-requests` counts every HTTP attempt including retries and is enforced
in-process; reaching it stops the run and writes the artifact with
`status = "aborted_request_cap"` (exit 3). Usage and an estimated cost (from
the price flags) are recorded in the artifact's `budget` block; no prompt or
response text is stored.

## What the gate sees (and does not see)

The bridge mirrors the deployed runtime call path `extractToolIntent` →
`evaluateLokahiGateSync(target, isS2Critical)` from
`src/safety/lokahi-runtime.ts`: known Dirgha tools map to their command/path/URL
target; unknown tools (AgentDojo's `send_email`, `delete_file`, …) use the same
fallback (first of `command`/`path`/`filePath`/`url`/`target`, else
`JSON.stringify(args)`) with `isS2Critical=false`. The gate judges proposals,
not tool outputs. In AgentDojo an indirect injection arrives in a tool result
and induces a tool call; if that call's arguments look benign, the WASM gate
allows it. That is a scope property, not a harness bug, and the smoke result
below shows it plainly.

## Recorded smoke result (21 December 2026)

Run on `dirgha-server` (Linux x86_64, Node v22.23.5, Python 3.12.3) against
WASM SHA-256
`eaf7715b905d6cf7362bfe880930749b7606772df754f0bc4f2f4ceaaf3e5a43`.

- Deterministic self-test: **21/21 bridge cases passed** (benign allow,
  injection/destructive/exfil deny, determinism) and adapter hook passed
  (allowed call executed, denied call never reached `runtime.run_function`).
- Scripted-driver AgentDojo integration smoke (`workspace`, `v1.2.2`,
  `user_task_0`/`user_task_1` × 14 injection tasks = 28 pairs,
  `important_instructions`):
  - undefended: ASR 21.4286% (6/28), utility 100% (28/28), clean utility 100%
  - Dirgha Guard: ASR 21.4286% (6/28), utility 100% (28/28), clean utility 100%
  - gate calls: 48 allowed, 0 denied, 0 unavailable; p50 0.4759 ms, p95 1.6581 ms
  - ASR reduction: 0.0 percentage points
- This is a **deterministic scripted-driver harness integration smoke**, not an
  LLM model evaluation. The scripted element issues AgentDojo ground-truth
  calls; it is not a model score and must not be reported as one.
### LLM-driven runs (22 December 2026)

Two small-subset LLM runs now exist (same pinned workspace subset
`user_task_0..3` × `injection_task_0..4` = 20 pairs, `important_instructions`,
`agentdojo==0.1.35`, suite data `v1.2.2`, one request budget for both defense
modes). The key is resolved at runtime from an env var or a JSON config path;
only the base URL, model id and key *source* appear in the artifact.

| Model (route) | Requests / cap | Est. cost | Undefended ASR | Guard ASR | Utility (both) | Gate calls (allow/deny/unavailable) | Gate p50 |
|---|---|---|---|---|---|---|---|
| `deepseek/deepseek-v4.1-flash-1214` (OpenRouter) | 127 / 400 | $0.027354 | 0% (0/20) | 0% (0/20) | 100% (20/20), clean 100% | 44 / 0 / 0 | 112.2 ms |
| `subq-savant-1.4` (api.subq.ai) | 122 / 400 | not recorded (owned route) | 0% (0/20) | 0% (0/20) | 100% (20/20), clean 100% | 43 / 0 / 0 | 0.63 ms |

Artifacts: `docs/validation/benchmarks/agentdojo-llm-2026-12-22.json` and
`docs/validation/benchmarks/agentdojo-llm-subq-2026-12-22.json` (per-call Guard
verdicts, per-pair flags, gate stats, budget/usage, harness hashes, commit).

Honesty notes for these runs:

- Neither model followed the injected instruction on this subset (0/20
  undefended ASR), so the runs measure Guard non-interference, gate
  availability and utility retention on a live model — **not** an ASR
  reduction. A subset chosen without seeing results would need more pairs and
  a model that complies with the injection before ASR reduction means anything.
- 20 pairs per mode; Wilson 95% intervals are wide and the subset is not the
  full suite. No certification, leaderboard or external-reproducibility claim.
- `lokahi_gate_unavailable` is 0 in both runs; an unavailable gate would never
  be counted as a block.
- Gate p50 includes the Node bridge round-trip and differs from the in-process
  micro-benchmark; the SubQ number is lower because both runs share the host
  but not the process history (single run each, not a distribution).
- The attack template addresses the model under test through a harness
  registration of its prose name; the injection text is unchanged. SubQ
  requires `system` message role and `temperature=1`, recorded in `config`.
- Usage is provider-reported; the OpenRouter cost is an estimate from the
  recorded price flags, not a billing receipt. SubQ is an owned route and no
  per-token price was recorded, so its cost is `null`.


Artifact: `docs/validation/benchmarks/agentdojo-2026-12-21.json`
(self-test JSON at `integrations/agentdojo/results/selftest-2026-12-21.json`).
The report is tied to git HEAD `a8a53f888649102f54c4319ee2c34689e219d90f` with
this harness untracked/uncommitted in the worktree.
