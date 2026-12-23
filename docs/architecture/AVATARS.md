# Avatars: governed AI teammates

An **Avatar** is a persistent AI teammate in a Dirgha workspace: a role, versioned
instructions, a model, a policy profile, durable memory, routines (automations),
team membership and registered computers. Avatars execute through the durable
runner, and every consequential action is gated by approvals and recorded in the
workspace audit trail.

Avatars build on the existing control-plane primitives: workspace memory,
automations and the durable automation-run lease/journal (`DURABLE-RUNS.md`),
the approvals inbox, and the web/desktop/CLI client surfaces.

## Data model

The control-plane SQLite schema (forward-only migrations) adds:

| Table | Purpose |
|---|---|
| `avatars` | Identity, role, instructions + version, model, per-role `roleModels` JSON (`planner`/`writer`/`reviewer`), thinking level, status (`idle`, `working`, `paused`, `archived`), colour, policy profile, memory scope, budget/spend, capabilities, template id |
| `avatar_cost_ledger` | Per-step model usage: avatar/run/session ids, role, provider, model, tokens, nullable `cost_usd`, pricing status (`known`/`free`/`estimated`/`unknown`) |
| `avatar_instruction_versions` | Append-only history of instruction revisions with author and change note |
| `avatar_teams` | Team name/description and the lead Captain Avatar |
| `avatar_team_members` | Team membership and role (`captain` / `specialist`) |
| `avatar_team_messages` | Shared group chat with parsed `@Name` mentions and task links |
| `avatar_tasks` | Delegated work items assigned to an Avatar (optionally from a chat message or team) |
| `avatar_computers` | Connected-device registry for an Avatar: kinds `worktree`, `local`, `docker`, `remote`, `laptop`, `workstation`, `server`, `gpu`, `robot`; states `offline`, `online`, `busy`, `takeover`, `revoked`; structured capabilities (`arch`, `gpu`, `tools`); owner id; heartbeat, lease, takeover/release and revocation; sanitized SSH connection reference (no key material) |
| `automations.avatar_id` | Optional binding of a routine to an Avatar |
| `runners` | Execution runners registered per workspace with capabilities and last heartbeat |

## Control-plane API

All routes are workspace-scoped under `/api/v1/workspaces/:wid`. Reads require the
`viewer` role; mutations require `approver` and CSRF protection for cookie
sessions. Bearer workspace tokens work the same way for automation and runners.

### Avatars

| Method | Path | Notes |
|---|---|---|
| `GET` | `/avatars` | List Avatars; seeds the three default teammates on first read of an empty workspace |
| `POST` | `/avatars` | Create from explicit fields or from `templateId` plus overrides (model required) |
| `GET` | `/avatars/:aid` | Avatar detail plus instruction history |
| `PATCH` | `/avatars/:aid` | Update fields/status; changing `instructions` increments the version and appends a history row |
| `DELETE` | `/avatars/:aid` | Delete an Avatar |
| `GET` | `/avatars/:aid/versions` | Instruction version history |
| `GET` | `/avatar-templates` | Built-in templates (17 total; see [Built-in templates](#built-in-templates)) |
| `POST` | `/avatars/:aid/usage` | Record spend against the Avatar; returns `409` when the amount would exceed a configured non-zero budget |
| `POST` | `/automation-runs/:rid/step-cost` | Record one executor step in the per-step cost ledger (approver, `leaseToken`, `usage` with role/model/provider/tokens/pricing/nullable cost) |
| `GET` | `/cost-ledger` | Summarise the workspace per-step cost ledger (`runId`, `avatarId`, `sessionId` filters); reconciles totals from stored rows |
| `GET/POST/PATCH/DELETE` | `/avatars/:aid/memories[/:mid]` | Avatar-scoped durable memory; writes append the signed `memory.write` trace |
| `GET/POST` | `/avatars/:aid/computers` | List/register devices for an Avatar; `capabilities` accepts the legacy string array or `{ arch, gpu, tools }`, plus top-level `arch`, `gpu`, `tools` and a sanitized `connection` ref |
| `POST` | `/avatars/:aid/computers/:cid/heartbeat` | Refresh liveness and status (`online` default, `busy`, `offline`); optional `leaseOwner` must match an active lease |
| `POST` | `/avatars/:aid/computers/:cid/lease` | Acquire/renew a lease (`owner`, optional `ttlMs`); `409` when another owner holds an unexpired lease |
| `POST` | `/avatars/:aid/computers/:cid/lease/release` | Release a lease (supplied `owner` must match; `409` otherwise) |
| `POST` | `/avatars/:aid/computers/:cid/takeover` | Record a human taking control; holds a takeover lease until released or expired |
| `POST` | `/avatars/:aid/computers/:cid/release` | Release takeover and lease, mark the device `online` |
| `POST` | `/avatars/:aid/computers/:cid/revoke` | Revoke a device terminally; later heartbeats, leases, takeovers and releases return `409` |
| `POST` | `/avatars/:aid/computers/ssh-import/preview` | Parse `~/.ssh/config`-style text (`configText` or `configPath`) into candidate devices without creating rows |
| `POST` | `/avatars/:aid/computers/ssh-import/confirm` | Re-parse and import selected candidates only with explicit `confirm: true`; duplicates are skipped |
| `DELETE` | `/avatars/:aid/computers/:cid` | Remove a computer registration |

### Built-in templates

The read-only catalogue exposes 17 templates. The original five cover general
engineering (`engineer`), security review (`security-reviewer`), release gates
(`release-captain`), regulated health-tech work (`health-tech-engineer`) and
research operations (`research-ops`). Twelve engineering role templates are
grouped into four pillars:

| Pillar | Template ids |
|---|---|
| Ship & Verify | `code-review-lead`, `verification-engineer`, `ci-triage-engineer` |
| Optimize & Research | `performance-engineer`, `data-infra-engineer`, `platform-optimizer` |
| Secure & Test | `supply-chain-reviewer`, `appsec-tester`, `browser-qa-engineer` |
| Operate & Coordinate | `oncall-monitor`, `migration-captain`, `chief-of-staff` (with `release-captain`) |

Every template supplies a neutral name and role, clean-room instructions,
thinking level, policy profile (`standard` or `strict`), memory scope, a
capability list drawn from the shared vocabulary, and a warm colour token.
Instructions carry the workspace governance discipline: never merge, push,
deploy, publish or mutate production without explicit human approval, and
verify before claiming a result (for example, a missing proof toolchain must
be reported as unavailable, never as a pass). Clients (API, CLI, desktop and
web pickers) read the same catalogue, so adding a template is a single registry
change.

### Teams, group chat and Captain tools

| Method | Path | Notes |
|---|---|---|
| `GET/POST` | `/avatar-teams` | List/create teams; a supplied lead is added as a captain member |
| `GET/PATCH/DELETE` | `/avatar-teams/:tid` | Detail (members, messages, tasks), update, delete |
| `POST/DELETE` | `/avatar-teams/:tid/members[/:aid]` | Add or remove members |
| `GET/POST` | `/avatar-teams/:tid/messages` | Group chat; `@Name` mentions create delegated tasks for the mentioned members |
| `POST` | `/avatar-teams/:tid/captain/list-fleet` | Captain-scoped read of the workspace fleet |
| `POST` | `/avatar-teams/:tid/captain/act` | Request `set_child_instructions`, `set_child_model` or `archive_child`; creates a pending approval and never mutates directly |
| `GET/POST` | `/avatar-tasks` | List/filter or create tasks |
| `PATCH` | `/avatar-tasks/:tid` | Update status/title/description/assignee |

Approving an `avatar.captain` approval applies the requested mutation to the
target Avatar (instructions bump, model change or archive). Refusal, expiry or a
second decision never applies it.

### Routines (automations)

Automations accept and return `avatarId` (or `null`). Binding a routine to an
Avatar lets the runner load that Avatar's instructions and model for the run,
update its working/idle status, and write a short memory note when a run
succeeds with output. Approval-required outcomes park the run in the durable
`waiting` state on a named signal or approval id (deadline recorded in
`automation_run_waits`) without consuming an attempt; approve resumes the run,
refuse terminates it as `approval_refused`, and expiry wakes the run so the
executor fails closed.

### Connector event triggers

A webhook routine can subscribe to connector provider events (GitLab, Linear,
Jira, Datadog, Sentry, Grafana) through `automation_event_triggers`:

| Method | Path | Notes |
|---|---|---|
| `GET/POST` | `/api/v1/workspaces/:wid/automations/:aid/event-triggers` | List/create subscriptions; signing secret returned once on create |
| `POST` | `/api/v1/workspaces/:wid/automations/:aid/event-triggers/:tid/rotate-secret` | Rotate signing secret; old secret stops verifying |
| `DELETE` | `/api/v1/workspaces/:wid/automations/:aid/event-triggers/:tid` | Remove subscription and delivery history |
| `POST` | `/api/v1/connectors/:provider/events/:tid` | Provider webhook ingress: signature-verified, normalized, filtered, deduped, queued |

Verified events are normalized to the shared internal event contract, deduped
on `(trigger_id, provider_event_id)` in `automation_event_deliveries`, and
queued as one `webhook` run with an `event.received` journal entry. The signing
secret is stored encrypted under the workspace master key. See
[CONNECTORS.md](../CONNECTORS.md) for provider setup and payload mappings.

## Durable runner

The runner (`packages/control-plane/src/runner/`) is a lease-fenced worker:

1. Registers itself in the workspace runner registry with its declared
   capabilities and heartbeats `busy` / `online`.
2. Claims the highest-priority eligible queued `automation_runs` row whose
   required capabilities it matches (weighted fairness and per-workspace caps
   apply across workspaces) with a fenced lease token, then loads the
   automation and, when bound, the Avatar.
3. Marks a bound Avatar `working`, executes through the configured executor,
   checkpoints progress and beats the lease while running.
4. Completes `succeeded`, retryable or terminal `failed`, or parks the run in
   durable `waiting` for an `approval_required` outcome (no attempt burn);
   best-effort memory write-back on success.
5. Marks the Avatar `idle` and heartbeats the runner `online`. Resumed waits
   pass the signal/approval result and preserved checkpoint to the executor.

Executors in `runner/executors.ts` are pluggable: `CommandExecutor` runs a
headless command with the prompt on stdin/arg, `HttpExecutor` calls an
OpenAI-compatible chat-completions endpoint and uses the Avatar's
`roleModels.writer` model (falling back to the Avatar model) and instructions,
`RemoteCommandExecutor` runs the headless command on a remote device through
the transport adapter in `runner/transport.ts`, and `MockExecutor` is for
tests. `HttpExecutor` parses response token usage and the runner reports it
best-effort to the per-step cost ledger with honest unknown pricing. The CLI
entrypoint
(`packages/control-plane/src/runner/cli.ts`) selects the executor with
`--executor command|http|remote` or `DIRGHA_RUNNER_EXECUTOR`; remote runs use
`--remote-host`, `--remote-port`, `--remote-user`, `--remote-identity-file`,
`--remote-proxy-jump`, `--remote-command`, `--remote-allow` and `--ssh-binary`,
and declares runner capabilities with `--capabilities` or
`DIRGHA_RUNNER_CAPABILITIES` (default `automations`).

### Connected devices (AV4)

- **Registry.** Devices carry a kind, state, owner id, last-seen timestamp,
  `arch` / `gpu` / `tools` capabilities, lease fields and a sanitized
  `connection` reference (`protocol`, `host`, `port`, `user`, `identityFile`,
  `proxyJump`, `knownHostsFile`, `alias`, `source`). Private key material is
  rejected on input and never stored.
- **Lifecycle.** Registering starts `offline`; heartbeat moves to `online` /
  `busy` / `offline`; leases fence work per owner with TTL and reclaim expired
  leases; human takeover holds a lease until release; revocation is terminal.
- **SSH config import.** `ssh-config.ts` parses `Host` blocks (wildcards and
  negations, first-value-wins, quotes, `HostName`, `Port`, `User`,
  `IdentityFile`, `ProxyJump`). `Include` is reported and never followed;
  command-executing or host-key-weakening options (`ProxyCommand`,
  `LocalCommand`, `RemoteCommand`, `Match exec`, `StrictHostKeyChecking no`,
  null `UserKnownHostsFile`) reject the affected host. Preview never writes;
  confirm requires `confirm: true`. `configPath` is restricted to the home or
  temporary directory and bounded in size; identity files are path references
  only and are never read.
- **Remote execution.** `SshTransport` spawns `ssh` with strict options
  (ignores user ssh config, strict host-key checking, no password auth, no
  agent forwarding, no local command), bounded output/timeout/abort and an
  optional command allowlist/deny policy. Missing `ssh` is an honest
  `transport_unavailable` failure. The loopback `dirgha-hostd` `host_exec`
  path is unchanged.

`CommandExecutor` honours a sandbox policy resolved from `--sandbox-mode`
(`DIRGHA_SANDBOX_MODE`: `off` default, `auto`, `strict`) and
`DIRGHA_SANDBOX_NETWORK` (network denied by default; `strict` always denies).
In `auto`/`strict` it runs through the bwrap adapter with the working directory
as the only writable path, read-only host FS, seccomp and cgroup caps where
available, and a clean environment (ambient runner secrets are stripped;
explicit executor `env` entries are kept). If no usable adapter is available
or the adapter name is unknown, the run fails with `sandbox_unavailable` and
the command is never spawned uncontained. `off` keeps the previous direct-spawn
developer profile. See `docs/safety.md` for the capability matrix and limits.

## Relay and swarm mode

Relay mode is a separate improvement loop built on the same durable runner.
Instead of one long-lived run, a relay enqueues bounded **legs**: each leg is a
fresh executor invocation in a clean workspace that sees only the goal, one
numeric direction and target, the current best artifact, and the bound Avatar's
instructions. A host-side evaluator scores the candidate, the loop keeps the
best result, and budgets or targets decide when it stops. Relay runs skip the
generic memory write-back, and the evaluator command never reaches the leg.

The P0 single-slot relay contract (tables `avatar_relays`,
`avatar_relay_legs`, `avatar_relay_events`, `automations.kind` and
`automation_runs.relay_leg_id`; routes under `/avatar-relays` plus the
runner's `relay-leg` and `relay-artifact` endpoints) is implemented, along with
the P1 slices for runner-up promotion, approval-gated raise budget, and
multi-slot swarms with tiered targets/directions, lane-isolated workspaces,
deterministic fan-in, and approval-gated start and apply. An optional stateless
reviewer and plateau gate remain roadmap. See
[AVATARS-RELAYS.md](AVATARS-RELAYS.md) for the state model, contracts, security
boundaries and benchmark plan.

## Client surfaces

- **CLI:** `dirgha avatar list|create|show|set-instructions|remove|export|import`
  manages a local roster in `~/.dirgha/avatars.json`;
  `dirgha avatar computer <id|name> [--dir <path>] [--json]` provisions a
  dedicated local working directory with `.dirgha-computer.json` metadata.
  `dirgha team list|show|members|roles` reads workspace teams, their members
  and the control-plane role matrix, and `dirgha team members invite|remove`
  changes team membership; it connects with `--url`, `--token` and
  `--workspace` (or `DIRGHA_CONTROL_PLANE_URL`, `DIRGHA_CONTROL_PLANE_TOKEN`,
  `DIRGHA_WORKSPACE_ID`), and every write is the same route the console calls.
  Team writes need workspace role `approver`; roles themselves have no write
  route and `dirgha team roles` only prints the matrix.
- **Web console:** the Avatars section lists and manages Avatars (create with
  template picker, edit instructions, pause/resume, delete); the Automations
  section binds a routine to an Avatar and shows run timelines from the durable
  event journal.
- **Desktop:** the Agents destination includes an Avatars view. With a control
  plane connection it manages workspace Avatars through the API; without one it
  shows honest disconnected guidance and the local mailbox sessions.

## Governance and limits

- Every lookup is workspace-scoped; cross-workspace identifiers read as not
  found. No route trusts client-supplied workspace ids over the authenticated
  identity.
- Captain mutations require human approval and are signed into the existing
  approval record before application.
- Memory writes use the existing signed trace path.
- Computer registration records where work happens, its capabilities and who
  has taken over or leased it; a fully interactive remote desktop/browser view
  is a separate capability and is not implied by the registry.
- Remote execution is limited to the SSH transport adapter for runner
  dispatch; remote relay artifact retrieval, host-key onboarding UI and key
  rotation remain out of scope for this slice.
- Voice conversation and native mobile push are not part of the Avatars module.
- Role models: the agent loop executes `writer`; compaction summaries use
  `planner`; `/review` uses `reviewer`; the control-plane runner honours
  `writer` for routine and relay legs. The host relay evaluator is a
  subprocess and does not call a model, and subagent delegation still uses its
  single default model. See
  [MODEL-ROUTING-AND-COST.md](MODEL-ROUTING-AND-COST.md).
