# Swarm CLI — SwarmSpec v1 through the DAG control plane

<!-- evidence: src/cli/subcommands/__tests__/swarm.test.ts packages/orchestrator/tests/dag/test_swarm_spec.py packages/orchestrator/tests/dag/test_swarm_runtime.py packages/orchestrator/tests/dag/test_swarm_receipts.py -->

`dirgha swarm` is the TypeScript front door to the Python DAG control plane's
`dag swarm` commands. The control plane (`packages/orchestrator`, Python
package `dag_ctl`) owns SwarmSpec v1 validation and wave planning, the
shared-host runtime, the run store (path-leased claims, renew, reaper), the
pre-write edit gate, the message router, route in-flight caps and offline
attempt-receipt verification. Each verb forwards to
`dag_ctl --state-dir <dir> --json swarm ...` and formats the JSON result, so
both surfaces run the same backend code.

## Usage

```bash
# Validate a SwarmSpec v1 YAML document
dirgha swarm validate packages/orchestrator/fixtures/swarm-spec-v1.example.yaml

# Compute waves, route ceilings, budgets and concurrency
dirgha swarm plan packages/orchestrator/fixtures/swarm-spec-v1.example.yaml --json

# Run the swarm end to end (shared-host by default; 2 workers)
dirgha swarm run swarm.yaml --adapter shared-host --workers 2 \
  --workdir work --repo . --ttl-s 30 --timeout-s 120

# Summarise a run: state, node counts, active leases and receipts
dirgha swarm status --root root-demo --state-dir .dirgha/swarm

# Verify an exported attempt-receipt bundle offline
dirgha swarm verify --dir export-bundle
```

`--json` prints the backend result verbatim as JSON. Exit codes: `0`
success, `1` backend or verification failure, `2` usage error.

## Commands

| Command | Backend call | Result |
| --- | --- | --- |
| `validate <spec>` | `swarm validate` | `valid`, `schema`, `id`, `root_dag_id`, `spec_sha256`, `node_count` |
| `plan <spec>` | `swarm plan` | normalized `nodes`, `waves`, expected calls/tokens, `cost_ceiling_usd`, `concurrency`, `route_caps`, `comms_ceiling`, `budget`, `within_budget` |
| `run <spec> [options]` | `swarm run` | `run_id`, `root_dag_id`, final `state`, node counts, `reassigned`, `orphans`, `receipt_count`, `workers` (`timed_out` when the timeout fired) |
| `status --root <id>` | `swarm store status --root` | `run_id`, `state`, node counts, `active_leases`, `receipt_count` |
| `verify --dir <path>` | `swarm verify --dir` | `verified`, `root_dag_id`, `receipt_count`, `message_count`, `head_sha256`, `log_digest` |

`run` options: `--adapter local|shared-host` (default `shared-host`),
`--workers <n>` (default 1 local, 2 shared-host), `--workdir <dir>` (default
`<state-dir>/work`), `--repo <dir>` for worker worktrees, `--ttl-s <n>`
(default 30) and `--timeout-s <n>` (default 120).

## State directory and backend

The control plane keeps its SQLite store at `<state-dir>/db`, resolved from
`--state-dir <dir>`, then `DIRGHA_DAG_STATE_DIR`, then `.dirgha/swarm` under
the current directory. `run` initialises the store and registers the spec's
comms roles and routes; `status` reads an existing store; `validate`, `plan`
and `verify` do not touch it.

`dirgha swarm` runs `python3 -m dag_ctl` with `packages/orchestrator/src` on
`PYTHONPATH`, or the executable named by `DIRGHA_DAG_BIN` (`dag` when the
package is installed with `pip install -e packages/orchestrator`). It requires
Python 3.11+ with `pyyaml` and `jsonschema`.

Backend errors keep their own codes and details: `validation_error` prints
each schema or semantic error path on stderr, `budget_exceeded` names the
metric and budget, `export_verify_failed` reports the failed bundle check, and
a backend exit without JSON fails closed with `swarm_bad_output`.

