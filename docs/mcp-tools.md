# MCP tools

<!-- evidence: src/cli/subcommands/__tests__/mcp.test.ts -->

`dirgha-native-host --mcp` serves these tools over stdio. This page is generated from the binary's own `tools/list` reply, so it matches the code.

Every call passes through the safety gate. Tools whose description starts with **Demo:** do not call real models, vendors or services, and their responses include `"simulated": true`.

Client-side, when these tools are bridged into a local agent with `bridgeMcpTools`, `createToolExecutor` governs every call before dispatch: deny policy, approval-required refusal, and read-only mode blocking apply to MCP-bridged tools, and a Guard decision record plus receipt is appended for each executed call when the executor has a `guardLog`. The bridge itself performs no permission check and ignores its `ToolContext`; see `docs/GUARD.md` §4.

Total: 24 tools. The Savvy computer-use tool surface and client configuration for opencode, Hermes and codex are in [mcp-guides.md](mcp-guides.md).

| Tool | Description | Inputs |
|---|---|---|
| `lokahi_verify_action` | Evaluate a proposed tool call, shell command, browser click, or robot S0/S1/S2 action against the gate rules (shell, file, secret and network checks, robot joint limits, and the S2 approval check) and append the decision to the signed audit ledger. S2... | `tool_name`*, `payload`*, `safety_class`*, `human_signature_verified`*, `approval_wait_ms`*, `approval_signature_hex`, `approver_public_key_hex`, `joint_velocity_rad_s`, `max_joint_velocity_limit` |
| `arniko_scan_sarif` | Normalize findings into SARIF or run a budget-bounded scan confined to an existing workspace directory. | `findings` or `scan_path`*, `package_purl` |
| `privacy_mask_text` | Mask raw API keys, tokens, and PII with deterministic <SECRET_HANDLE_NN> handles via PrivacyFlow before cloud LLM transmission. | `text`* |
| `dom_verify_target` | Disabled and fails closed until an authoritative browser snapshot provider is connected; caller snapshots are not certified as live. | `snapshot`*, `requested_generation`*, `idx`* |
| `mgp_memory_recall` | Recall verified trajectories from the HKUDS/MGP v0.1.1 lexical & LightRAG entity graph. | `query`* |
| `vault_list_masked` | Return masked hints (e.g. 'Visa ···· 4242') and bound origins from the OS-keychain AES-256-GCM vault without exposing raw secrets. | none |
| `dirgha_workspace_get` | [L3 Robotics Plugin] Return the resolved robot, scene, policy, simulation, eval and safety configuration. | `workspace_id`* |
| `dirgha_sim_reset` | [L3 Robotics Plugin] Reset a MuJoCo simulation session to the initial state with a deterministic seed. | `session_id`*, `seed` |
| `dirgha_sim_step` | [L3 Robotics Plugin] Apply an action to a simulation session for one or more physics steps. | `session_id`*, `action`* |
| `dirgha_sim_observe` | [L3 Robotics Plugin] Return current joint state, sensor data, and image artifact references. | `session_id`* |
| `dirgha_policy_load` | [L3 Robotics Plugin] Load a LeRobot/openpi policy checkpoint and return its observation/action contract. | `workspace_id`*, `policy_id`* |
| `dirgha_policy_infer` | Demo: [L3 Robotics Plugin] Return a deterministic offline action chunk; no policy model was called. | `policy_session_id`*, `observation`* |
| `dirgha_eval_run` | [L3 Robotics Plugin] Run a reproducible MuJoCo 3.17.0 evaluation suite with Wilson 95% CI and repro_hash. | `workspace_id`*, `suite`* |
| `dirgha_trace_get` | [L3 Robotics Plugin] Return a summary, repro_hash, and safety events for an episode trace. | `trace_id`* |
| `dirgha_replay_create` | [L3 Robotics Plugin] Create a standalone browser replay HTML viewer and return its path and trace hash. | `trace_id`* |
| `dirgha_gate_check` | [L3 Robotics Plugin] Evaluate a release gate against an eval run via Lokahi Rule 14/17/18. | `workspace_id`*, `profile`* |
| `dtrack_generate_vex` | [dtrack-rs] Parse a CycloneDX 1.6, SPDX 3.0, Cargo.lock, or package-lock.json and emit a caller-signed CSAF 2.0 / VEX bundle. Requires `DIRGHA_DTRACK_SIGNING_KEY` outside the workspace; external trust requires an independently trusted public key. No VEX statements are invented by default. | `project_name`*, `project_version`, `sbom_json`, `lockfile_text`, `lockfile_path`, `vex_statements` |
| `physical_ai_vla_infer` | Demo: [Physical AI Brain & World Gateway] Generate an offline simulated action preview; no pi0/openpi, GR00T/Cosmos, Dream Labs, or LeRobot model/network call is made. | `provider`*, `model_id`*, `task_instruction`*, `joint_positions`, `min_confidence_for_autonomy` |
| `hf_lerobot_dataset_sync` | Demo: [Hugging Face LeRobot Gateway] Package a local placeholder LeRobot v2.0 bundle; nothing is uploaded. | `repo_id`*, `robot_type`*, `fps`, `total_episodes`, `total_frames`, `dof`, `episode_trace_blake3` |
| `hardware_cad_pcb_generate` | Demo: [Hardware CAD/PCB/Blender Gateway] Generate deterministic placeholder CAD/PCB files locally; no vendor service is contacted. | `artifact_id`*, `tool_kind`*, `component_name`*, `params_summary` |
| `hardware_vendor_quote_order` | Demo: [Robotics & PCB Vendor Gateway] Produce a deterministic local quote only; no vendor is contacted and no order is placed. | `quote_id`*, `vendor`*, `design_artifact_blake3`*, `quantity_units`, `place_order`, `lokahi_rule14_approved`, `vault_origin_verified` |
| `robotics_skill_invoke` | Demo: [Assembled Robotics Skills Pack] Invoke deterministic offline skill stubs; fixed outputs are marked simulated. | `skill_id`*, `target_subject`*, `params` |
| `cockpit_state_snapshot` | [Desktop & Mobile Remote Control Cockpit] Return the live multi-tile state snapshot (3D MuJoCo/PCB/Anatomy viewports, WebXR/Touch Teleop joystick, Lokahi Rule 14 approval queue, and event inbox) and write data/cockpit.html. | `active_viewport` |
| `dirgha_acceptance_run` | [Integrator Site Acceptance Pack] Execute the 20-scenario MuJoCo perturbation matrix (Nominal, Payload +30%, Sensor Noise, and Voltage Droop gate the verdict; Nominal Seed Variations are reported as a separate non-gating signal) and emit an Ed25519-signed SiteAcceptanceDossier + customer sign-off HTML... | `site_name`*, `robot_id`*, `safety_limit_rad_s` |

`*` marks required inputs. Run `tools/list` yourself for the full JSON schemas.

## Calling a tool

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | dirgha-native-host --mcp
```

## Workflow tools on `dirgha mcp serve`

`dirgha mcp serve` (`src/cli/subcommands/mcp.ts`) serves the built-in coding tools plus eight Linear-parity workflow tools from `src/mcp/workflow-tools.ts`. They operate on the local work provider in the server's working directory (`.dirgha/work/items.json`), the workspace audit key and evidence ledger, and the deterministic merge gate. Every tool validates its arguments, returns JSON text content, and fails closed with `isError: true` instead of throwing.

| Tool | Description | Inputs |
|---|---|---|
| `dirgha_work_list` | List local work items from `.dirgha/work/items.json`, with optional status, label, assignee, project and limit filters. | `status`, `label`, `assignee`, `project`, `limit` |
| `dirgha_work_show` | Show one local work item by id, including comments and relations. | `id`* |
| `dirgha_work_new` | Create a local work item. | `title`*, `description`, `priority`, `labels` |
| `dirgha_work_update` | Update status, priority, assignee or labels and optionally append a comment. | `id`*, `status`, `priority`, `assignee`, `labels`, `comment` |
| `dirgha_work_comment` | Append a comment to a local work item. | `id`*, `comment`* |
| `dirgha_work_decide` | Record a signed work decision receipt (`dirgha.decision-receipt/1`) in the workspace evidence ledger with the workspace audit key. | `item`*, `decision`*, `reason_code`*, `rationale` |
| `dirgha_receipt_verify` | Verify a receipt JSON/JSONL file offline with the same verifiers as `dirgha receipt verify`; defaults to the workspace audit public key when present. | `path`*, `public_key` |
| `dirgha_merge_check` | Evaluate the deterministic merge gate read-only; never merges and refuses `apply`. | `pr`*, `repo`, `reviewer`, `model`, `risk`, `policy`, `review`, `diff` |

`*` marks required inputs. `dirgha_merge_check` is dry-run only: it reports `dry_run: true`, `merged: false` and the gate verdict, and passing `apply: true` is refused before any `gh` call.

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | dirgha mcp serve
```
