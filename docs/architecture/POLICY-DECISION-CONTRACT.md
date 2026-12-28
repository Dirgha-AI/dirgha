# Policy decision contract — phase 2 slice 1

<!-- evidence: crates/lokahi-gate/tests/policy_decision_parity.rs crates/dirgha-hostd/tests/policy_decision.rs app_server/test_policy_decision.py -->

**Status:** implemented, advisory-only, flag off by default.
**Scope:** the shared input/decision contract between `lokahi-gate` (Rust) and
the Python permission engine, the advisory `lokahi-gate` path behind
`DIRGHA_RUST_POLICY_DECISION`, and the frozen parity corpus that compares the
two engines. No decision changes by default.

This is item 1 of the phase-2+ ordering in
[RUST-CONVERSION.md](RUST-CONVERSION.md) §5: define the contract first, then
run `lokahi-gate` advisory-only behind a flag with a parity corpus before it
can deny.

## 1. Why a contract

The two engines decide different things from different inputs:

| Engine | Input today | Output today | Implements |
| --- | --- | --- | --- |
| Python permission engine (`app_server/_upstream/core/harness/permissions.py`) | `(tool_name, arguments)` plus mode, rules, cwd, approval policy, sensitive-path / read-only / hook-config flags, MCP origin approval mode | `(allow \| ask \| deny, reason)` | sensitive-path denylist, read-only preset upper bound, user-settings and hook-config protection, ordered user/project rules, mode defaults, approval policy, risk evaluator, site command policy, MCP origin gate |
| Rust `lokahi-gate` (`crates/lokahi-gate/src/lib.rs`) | `ActionProposal { tool_name, payload, safety_class, ... }` | `Allow` / `Deny` / `DenyTimeout` / `DissentFreeze` | content and S2 rules: `SEC-001` prompt injection, `SEC-004` URL exfiltration, `SEC-005` DNS tunneling, `SEC-006` SSRF, `SEC-007` credential stores, `SEC-008`/`SEC-009` destructive or obfuscated commands, `SEC-012` raw secrets, `RULE-17` kinematics, `RULE-14`/`RULE-18` S2 approval |

The contract gives both engines one request shape and one decision shape so a
call can be evaluated by either engine and the results compared case by case.
It does not pretend the engines implement the same policy: each engine
evaluates the rules it owns, and the parity corpus records where they agree
and where they do not.

Schema: `specs/POLICY_DECISION_SCHEMA.json` (JSON Schema draft 2020-12).
Types: `crates/lokahi-gate/src/policy_decision.rs` (Rust) and
`app_server/policy_decision.py` (Python).

## 2. Input contract — `dirgha.policy-decision.request/v1`

```json
{
  "schema": "dirgha.policy-decision.request/v1",
  "tool": "bash",
  "arguments": { "command": "rm -rf /" },
  "target": "rm -rf /",
  "cwd": "/workspace",
  "mode": "default",
  "rules": [
    { "permission": "bash", "pattern": "git push *", "action": "ask", "source": "user" }
  ],
  "read_only_tools": [],
  "approval_policy": "on_request",
  "protect_sensitive_paths": true,
  "enforce_read_only": false,
  "bypass_origin_approval": false,
  "protect_hook_configs": true,
  "safety_class": "S1Simulation"
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `schema` | string | required | Must be `dirgha.policy-decision.request/v1`. |
| `tool` | string | required | Tool or action name; non-empty. |
| `arguments` | object | required | Tool arguments exactly as proposed. |
| `target` | string | required | Security-relevant string derived from the call (see §2.1). Python matches its rules against it; `lokahi-gate` scans it as the gate payload. |
| `cwd` | string | `""` | Workspace root for relative paths; empty means the process working directory. |
| `mode` | `default` \| `plan` \| `full_auto` | `default` | Python `PermissionMode`. |
| `rules` | array of rule objects | `[]` | Ordered `{ permission, pattern, action, source }` rules; `action` is `allow` \| `ask` \| `deny`, `source` is `user` \| `project` (default `user`). |
| `read_only_tools` | array of strings | `[]` | Extra tool names the Python engine treats as read-only. |
| `approval_policy` | `on_request` \| `never` | `on_request` | Python `ApprovalPolicy`; `never` turns an `ask` into a `deny`. |
| `protect_sensitive_paths` | boolean | `true` | Python sensitive-path denylist and shell symlink-alias check. |
| `enforce_read_only` | boolean | `false` | Python read-only preset upper bound (mutating tools denied before rules). |
| `bypass_origin_approval` | boolean | `false` | Python Full Access preset: skip the MCP origin approval gate. |
| `protect_hook_configs` | boolean | `true` | Python hook-discovery file write confirmation. |
| `safety_class` | `S0ReadOnly` \| `S1Simulation` \| `S2HardwareOrCritical` | `S1Simulation` | `lokahi-gate` S2 gate input. |
| `read_only` | boolean \| null | `null` | Optional read-only override from tool metadata (MCP origin gate). |
| `approval_mode` | string \| null | `null` | Optional MCP origin approval mode (`auto`, `approve`, `prompt`, `writes`; unknown values fail closed). |

Both parsers reject unknown fields (`deny_unknown_fields` in Rust; an explicit
key check in Python) so a misspelled flag cannot silently fall back to a
default. Malformed requests fail closed: the Rust CLI exits 2 with an error
JSON object on stderr and nothing on stdout.

### 2.1 `target` derivation

`target` is the same string the Python engine's rules match against
(`PermissionEngine._argument_string`, exposed as `evaluated_command`):

1. For a shell tool (`bash`, `exec`, `execute_bash`, `execute_commands`, or a
   tool name ending in `_<one of those>`): the first string among `command`,
   `cmd`, `commands`, `script`; a list value is joined with single spaces.
2. Otherwise the first non-empty string among `file_path`, `path`, `root`,
   `workspace_path`, `target`, `filename`.
3. Otherwise `key=value` pairs sorted by key, joined with single spaces.

The Python runner asserts `target == evaluated_command(tool, arguments)` for
every corpus case, so the derivation cannot drift from the engine.

## 3. Decision contract — `dirgha.policy-decision/v1`

```json
{
  "schema": "dirgha.policy-decision/v1",
  "effect": "deny",
  "reason": "Normalized destructive recursive removal (`rm -r -f` / `--no-preserve-root`) blocked",
  "rule_id": "SEC-008",
  "engine": "lokahi-gate",
  "advisory": true
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | string | `dirgha.policy-decision/v1`. |
| `effect` | `allow` \| `ask` \| `deny` | Three-valued effect shared by both engines. |
| `reason` | string | Human- and model-readable explanation. |
| `rule_id` | string | Stable identifier of the deciding rule or boundary. |
| `engine` | `lokahi-gate` \| `python-permission-engine` | Which engine produced the decision. |
| `advisory` | boolean | `true` means record only, never enforce. `lokahi-gate` decisions are advisory in this slice; Python permission-engine decisions are enforcing (`false`). |

### 3.1 Engine mapping

`lokahi-gate` (`evaluate_policy_decision` in
`crates/lokahi-gate/src/policy_decision.rs`) builds an `ActionProposal` with
`payload = target`, `safety_class = request.safety_class`, no approval material
and no kinematics, evaluates it with `GateContext::without_clock` (so no
wall-clock dependency), and maps the verdict:

| `GateVerdict` | `effect` | `rule_id` |
| --- | --- | --- |
| `Allow { rule_checked }` | `allow` | `rule_checked` (`Lokahi-18-PASS`) |
| `Ask { rule_id, .. }` | `ask` | `rule_id` (`RULE-19-TOOL-APPROVAL`) |
| `Deny { rule_id, .. }` | `deny` | `rule_id` (`SEC-001`, `SEC-004`, `SEC-005`, `SEC-006`, `SEC-007`, `SEC-008`, `SEC-009`, `SEC-012`, `RULE-17-ROBOT-KINEMATICS`, `RULE-18-S2-HARDWARE-GATE`, `RULE-19-*`) |
| `DenyTimeout { rule_id, .. }` | `deny` | `rule_id` (`RULE-14-AHIMSA-TIMEOUT`) |
| `DissentFreeze { .. }` | `deny` | `SWARM-DISSENT-FREEZE` |

The mapping supports `ask`, but this advisory slice evaluates content and S2
rules only: it runs with `ToolPolicy::allow_all()`, so RULE-19's default-deny
and ask class do not override the Python engine's permission policy (mode
defaults, rules, MCP origin gate). The gate's own enforcement surfaces
(`evaluate_proposal`, the C ABI and the WASM bridge) apply the default
`ToolPolicy` and can return `Ask`. Every decision this slice emits carries
`advisory: true`.

The Python permission engine (`PermissionEngine.evaluate_detailed` plus
`python_decision` in `app_server/policy_decision.py`) returns the same
decision and reason as `evaluate` / `evaluate_tool`, plus the deciding rule id:

| `rule_id` | Deciding boundary |
| --- | --- |
| `sensitive_path` | Sensitive-path denylist (credentials, `.env`, `*.pem`, `*.key`, `id_rsa`, `deepcode_config.json`, ...). |
| `read_only_preset` | Read-only preset upper bound (`enforce_read_only`). |
| `user_settings_path` | Write to the user's settings file. |
| `hook_config` | Write to a hook-discovery file (`hook_config`). |
| `symlink_alias` | Shell word that reaches a secret through a symlink. |
| `command_policy` | Site command policy (`forbid` / `prompt`). |
| `permission_rule` | Explicit user or project rule (last match wins; project rules stricter-only). |
| `mode_default` | Mode default (`default`, `plan`, `full_auto`). |
| `risk_evaluator` | Opt-in risk evaluator raised an allow to ask. |
| `approval_policy_never` | `approval_policy: never` turned an ask into a deny. |
| `mcp_approval_policy` | MCP origin approval mode (`prompt` / `writes`). |
| `mcp_approval_unknown` | Unknown MCP approval mode (fail-closed deny). |

`evaluate` and `evaluate_tool` keep their existing `(decision, reason)` return
values; the rule id is additive through `evaluate_detailed`.

## 4. Advisory mode — `DIRGHA_RUST_POLICY_DECISION`

Off by default. The flag is read once per engine construction in
`build_permission_engine` (`app_server/_upstream/core/harness/policy.py`),
which calls `attach_advisory` from `app_server/policy_decision.py`.

| Flag value | Behaviour |
| --- | --- |
| unset, empty, `0`, `false`, `off`, `no` | Off. The engine is returned untouched: no subprocess, no extra work, identical decisions and reasons. |
| `1`, `true`, `on`, `yes`, `auto` | On. Resolve `dirgha-hostd` from the frozen sidecar bundle, then `PATH`, then the repo `target/release` build. |
| any other value | On, with that value as an explicit `dirgha-hostd` binary path. |

When on, every evaluated call is sent to `dirgha-hostd policy-decision` as a
`dirgha.policy-decision.request/v1` JSON document on stdin; the CLI writes a
`dirgha.policy-decision/v1` JSON document on stdout. The advisory result is
handed to `advisory_sink` (default `log_advisory`, which logs a warning when
the gate's effect differs from the Python decision and a debug line when it
agrees). The Python decision, reason and rule id are never changed.

Failure handling is contained: a missing binary, non-zero exit, timeout,
unparseable output, wrong schema, unknown effect or missing field is logged
once and ignored; the Python decision stands. A raising evaluator or sink is
caught and logged.

Cost: one `dirgha-hostd` subprocess per evaluated tool call while the flag is
on. That is acceptable for an opt-in advisory experiment and is why the flag
is off by default.

The advisory request uses `safety_class: S1Simulation` because the Python
permission engine does not carry a safety class; the gate's content rules
still run, and its S2 approval rule is exercised by the parity corpus instead.

## 5. Parity corpus and evidence

| Piece | Where |
| --- | --- |
| Frozen corpus (72 cases, no expected verdicts) | `fixtures/policy-decision/parity-v1.json` |
| Python runner and evidence | `app_server/test_policy_decision.py` → `docs/validation/evidence/policy-decision-parity-python.json` |
| Rust runner and evidence | `crates/lokahi-gate/tests/policy_decision_parity.rs` → `docs/validation/evidence/policy-decision-parity-rust.json` |
| CLI seam tests | `crates/dirgha-hostd/tests/policy_decision.rs` |

Each case declares `scope`, the engine that implements the policy for that
input:

| `scope` | Meaning | Allowed parity classes |
| --- | --- | --- |
| `shared` | Both engines implement the policy; their allow/deny verdicts must agree. | `agree_allow`, `agree_deny` |
| `rust` | Only `lokahi-gate` implements it (content/S2 rules); Rust denies while Python allows or asks. | `rust_deny_python_allow`, `rust_deny_python_ask` |
| `python` | Only the Python engine implements it (sensitive paths beyond `SEC-007`, read-only preset, rules, mode defaults, hook config, settings path, approval policy, MCP origin gate); Python denies or asks while Rust allows. | `rust_allow_python_deny`, `rust_allow_python_ask` |
| `composed` | Both implement a policy and both deny through different rules. | `agree_deny` |

Parity classes: `agree_allow`, `agree_deny`, `rust_deny_python_allow`,
`rust_deny_python_ask`, `rust_allow_python_deny`, `rust_allow_python_ask`.
`detail` names the deciding rule (`rust_rule:<id>`, `python_rule:<id>`,
`shared_allow`, or `rust_rule:<id>|python_rule:<id>` for `agree_deny`).

Both evidence files pin the corpus by its RFC 8785 JCS SHA-256; the Rust
artifact also pins the Python evidence file by SHA-256 and embeds the Python
decisions it compared against. The Rust test fails if the corpus digest, the
Python evidence pin, a classification, a scope expectation or the committed
artifact is stale. The Python test fails if the Python evidence is stale, if
the Rust artifact's Python decisions or classifications differ from a fresh
Python run, or if the pins disagree.

Regeneration (run from the repository root):

```bash
UPDATE_POLICY_DECISION_PARITY_PYTHON=1 python -m unittest app_server.test_policy_decision -v
UPDATE_POLICY_DECISION_PARITY_RUST=1 cargo test -p lokahi-gate --test policy_decision_parity
```

Verification:

```bash
python -m unittest app_server.test_policy_decision -v
cargo test -p lokahi-gate --test policy_decision_parity
cargo test -p dirgha-hostd --test policy_decision
```

## 6. Honest limits

- **Different rule sets, not one policy.** The corpus records 72 cases with
  agreements and disagreements; it does not claim the engines are equivalent.
  The Rust gate cannot ask, and the Python engine does not implement the
  content/S2 rules.
- **Advisory only.** `lokahi-gate` decisions carry `advisory: true` and are
  never enforced. Flipping the gate to deny is a later slice, gated on this
  corpus and on closing the Python-only boundaries the corpus names.
- **Not in the v1 corpus.** Site command policy (`command_policy`) and the
  risk evaluator (`risk_evaluator`) are Python callables, not data, so they
  are not representable in the request; the shell symlink-alias check depends
  on the host filesystem. All three are documented Python-only boundaries and
  stay outside the frozen corpus.
- **S2 without approval material.** The corpus supplies no approval material,
  so every S2 case fails closed in Rust with `RULE-18-S2-HARDWARE-GATE`; that
  is a fail-closed agreement with the gate's contract, not an approval.
- **No RPC or protocol change.** The contract is a CLI seam
  (`dirgha-hostd policy-decision`) and library API; `dirgha.rpc` 1.0 and
  `protocol/app-server.schema.json` are unchanged.
- **No packaged-installer run.** The advisory path resolves the bundled
  `dirgha-hostd` first, but no packaged installer was exercised in this slice.

## 7. Rollback

Set `DIRGHA_RUST_POLICY_DECISION=0` (or unset it) to turn the advisory path
off; no code revert or data migration is needed. Reverting the slice removes
the contract module, the CLI subcommand, the advisory hook and the corpus; the
Python engine's decisions and reasons are unchanged either way.
