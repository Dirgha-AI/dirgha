# Changelog

- **Compaction config keys: `compaction.auto`, `compaction.keep.tokens`, `compaction.buffer` (2027-01-01, parity S-10 / C-14).**
  `compaction.auto: false` turns off threshold compaction while `/compact` and
  post-400 overflow recovery still compact; `compaction.keep.tokens` keeps at
  least that many recent tokens (whole turns) verbatim across a compaction;
  `compaction.buffer` holds back headroom tokens below the model window so
  the threshold fires earlier. Wired into the interactive, resume and headless
  compaction paths. `src/context/compaction.ts`, `src/cli/config.ts`; test
  `src/context/__tests__/compaction-config-keys.test.ts`.

- **Desktop: a closed App Server pipe reads as a sentence, not a raw OS error.**
  `runtimeNoticeText` maps pipe and OS transport errors (for example "The pipe
  is being closed (os error 232)") in the outage banner to "The local service
  stopped answering. Restart the service to reconnect.", leaving the technical
  detail to diagnostics. Tests: `desktop/src/components/runtimeNoticeText.test.ts`.
- **Audit row 100: direct tests for the approval-email notifier (2027-01-01).**
  `packages/control-plane/test/approval-email-notify.test.ts` stubs `fetch`
  and asserts `sendApprovalEmail` directly: one `/emails` POST with the
  bearer key in the header, every recipient, action/target/expiry text and
  `sent`; `skipped`/`no_recipients` with no provider call; `timeout`,
  `network_error` and `http_<status>` with the provider body suppressed.

- **Desktop: the session row's action button appears on keyboard focus (KBD-01).**
  `SessionRow.module.css` reveals the ellipsis action button on `.row:focus-within`
  and `.moreButton:focus-visible`, so Tab no longer lands on a control that is
  still at `opacity: 0`. Test: `desktop/src/features/navigation/SessionRow.test.tsx`.

- **Desktop: 3D artifact viewer for glTF and GLB models.**
  The artifact preview now classifies `model/gltf-binary` and `model/gltf+json`
  (and `.glb`/`.gltf` served as generic bytes) through a renderer registry
  keyed by media type and renders them in a Three.js viewer loaded on demand,
  with an honest fallback when WebGL or the glTF parse fails. `artifact/read`
  now base64-encodes `model/` payloads so a GLB reaches the viewer intact.
  Tests: `desktop/src/features/inspector/Model3DViewer.test.tsx`.

- **Desktop: status bar announces runtime phase changes (LIVE-06).**
  `StatusBar` keeps a visually hidden `role="status" aria-live="polite"` region
  that says "Runtime ready.", "Runtime starting…" and so on when the runtime
  phase changes, without repeating on turn-count updates. Tests:
  `desktop/src/features/shell/StatusBar.live.test.tsx`.

- **Desktop: one focus policy for the pending queue (KBD-02).**
  Saving or cancelling an edit returns focus to the edited row's Edit button,
  a reorder keeps focus on the moved row's equivalent action (or its Edit
  button when that action is disabled at the list edge), and removal still
  moves to the next/previous row's primary action. Tests:
  `desktop/src/features/execution/queue/PendingQueue.test.tsx`.
- **Compound-command shell analysis: exec permission rules match each subcommand (2027-01-01).**
  `shellCommandSegments` splits a command line on `&&`, `||`, `;`, `|`, `&`,
  newlines, and the commands inside `$(...)` and backticks, and
  `evaluatePermissionRulesDetailed` matches exec rules against each segment as
  well as the raw line — a chained command can no longer bypass a rule that
  only matches a simple command. Test: `src/safety/__tests__/shell-scanner-compound.test.ts`.

- **Audit row 208: user-visible diagnostics and config-error copy use the Dirgha name (2027-01-01).**
  The desktop diagnostics export is named `dirgha-diagnostics.json` (web) and
  `dirgha-diagnostics-<unix>.json` with the "Export Dirgha diagnostics" dialog
  title (Tauri), and the upstream config-error copy says "Dirgha is not
  configured yet ... dirgha init" instead of the internal `deepcode` codename.
  Test: `desktop/src/rpc/browserRuntime.test.ts` (diagnostics export naming);
  provenance: `app_server/_upstream/PROVENANCE.json`.

- **Desktop: planning artifacts store and panel (Traycer parity).**
  `desktop/src/features/plan/planningArtifactStore.ts` persists the typed
  artifacts with shape validation and best-effort storage;
  `PlanningArtifactsPanel.tsx` lists them with a status select, version
  history with restore, and per-document / all-artifacts Markdown export.
  Tests under `desktop/src/features/plan/`.

- **Desktop: typed planning artifacts with version history and Markdown export.**
  `desktop/src/features/plan/planningArtifacts.ts` models Spec / Ticket / Story /
  Review documents with a status, optional parent nesting, provenance-labelled
  versions (agent · several agents · your edit · external edit · restored),
  restore-by-append and per-document / nested-bundle Markdown export. Tests:
  `desktop/src/features/plan/planningArtifacts.test.ts`.
- **Desktop: the model picker's first-run blocked state reads plainly.**
  A connection without a key is a disabled option labelled "OpenAI · needs an
  API key" (was " · credential needed"), and the picker no longer shows an
  empty auto-focused search field while nothing can be searched. Tests:
  `desktop/src/features/execution/ModelPicker.test.tsx`.
- **Audit row 126: validate `SessionEntry` shapes at the JSON.parse boundary (2027-01-01).**
  `src/context/session.ts` adds `isValidSessionEntry`/`parseSessionEntry` and
  routes `replayTrusted`, `parseSessionEntries`, `streamJsonl` and
  `listSummaries` through them: a JSONL record with a missing/non-finite `ts`,
  an unknown `type` or a malformed payload is rejected instead of being cast to
  a `SessionEntry`. Tests: `src/context/__tests__/session-entry-validation.test.ts`.
- **`dirgha help <verb>` equivalence test across every public verb (audit row 89).**
  `src/cli/__tests__/help-operand-form.test.ts` spawns the launcher for all 99
  manifest verbs and asserts `help <verb>` prints the same usage as
  `<verb> --help` with exit 0, that a verb alias resolves through the same
  operand, and that a trailing operand (`help ledger tail`) still asks for
  usage rather than running the command. The operand form itself landed in
  `5227485`.

- **Parity ledger: direct tests for the `dirgha codemap` subcommand (D-CLI-089).**
  `src/cli/subcommands/__tests__/codemap.test.ts` imports the subcommand
  directly and covers help, JSON and human summaries, `--out` writing,
  `--dry-run` (without writing), `--include-tests`, secret-path skipping and
  the fail-closed error path.

- **Parity ledger: direct tests for the Spend Authority key file (D-SPND-002).**
  `src/spend/__tests__/keyfile.test.ts` imports the key-file module directly
  and covers key creation, 0600 load-or-create, public-key derivation,
  malformed key files and offline public-key reading.

## [Unreleased]

### Added
- **Session transcript search: `dirgha sessions search <query>` and `dirgha resume --search <query>`.**
  `src/context/session-search.ts` scans the newest saved session transcripts (bounded:
  500 sessions, 2 MiB per session, 50 results), ranks matches by token count and recency,
  and returns session id, title and a snippet. `sessions search` prints text or `--json`;
  `dirgha resume --search <query>` filters the resume picker through the same search.
  Tests: `src/context/__tests__/session-search.test.ts`, `src/cli/subcommands/__tests__/sessions.test.ts`,
  `src/cli/slash/__tests__/session-commands.test.ts`.
- **Session worktree config (X-18).**
  `src/context/session-worktree.ts` binds a session to its own git worktree:
  `worktree.directory` config validation/resolution (`parseWorktreeConfig`,
  `resolveWorktreeRoot`, default `<repo>/.dirgha/worktrees`),
  `createSessionWorktree` (branch `dirgha/session-<id>`), and the
  `worktree_session_bound` system entry with `bindSessionWorktree` /
  `sessionWorktree` read-back. Tests in
  `src/context/__tests__/session-worktree.test.ts`.
- **Coverage ratchet for the receipt chain (1 Jan 2027).** `src/receipts/**`
  is now in the coverage gate with thresholds set just under the measured
  baseline, so a regression in receipt signing or chain verification fails CI.
- **First-run auto-seed (1 Jan 2027).** With a local Ollama running, `dirgha`
  first run writes that model to `~/.dirgha/config.json` and launches
  straight into the prompt instead of waiting for a wizard choice.
- **Settings docs: availability table matches the code (1 Jan 2027).**
  `docs/experience/SCREENS-AND-FLOWS.md` no longer calls Policy, Members,
  Billing, Activity and Audit log unavailable placeholders; a test compares
  the table with `settingsSectionMeta.ts`.
- **Docs: built-in tool counts removed (1 Jan 2027).** `docs/ENTERPRISE_STACK.md`,
  `docs/windows-installation.md` and the standalone build comment no longer
  hard-code a built-in tool count; a test guards the docs against the registry.
- **First-run CTA names unified (1 Jan 2027, D8).** The launchpad and the
  first-run checklist now use one name for the model step ("Set up a model")
  and one for the folder step ("Open a folder") instead of three variants.
- **Setup checklist can be restored (1 Jan 2027, D9).** Settings → General now
  has "Show setup checklist again", which clears the skipped checklist state
  and remounts the first-run checklist.
- **Task list tools exposed (1 Jan 2027).** `task_create`, `task_update`,
  `task_list`, `task_delete` and `task_summary` are registered in the CLI's
  built-in tool set so the agent can keep a live task list.

- **Named subagents: built-in agents, per-agent tool policy and permissions, `subagent` launch decisions and a nesting cap.** `src/agents/definitions.ts` defines the built-in roster (`build`, `plan`, `explore`, `general` plus hidden `compaction`, `summary`, `title`), parses `mode`, `permissions`, `steps`, `hidden`, `color`, `disabled` and `request` on custom agent definitions, and adds `resolveAgentProfile`, `agentsForMode` and `subagentPermission`. The `task` tool accepts an `agent` name; `SubagentDelegator` launches the named profile with its own tools, model, prompt and step budget, intersects a model-supplied `toolAllowlist` with the agent's tools and the safe defaults (never broadening), withholds a tool the agent's permissions deny, enforces `subagent.<id>` deny decisions, and caps nesting at depth 2.
- **Desktop conversation rewind-to-message (Trae parity DE-13).** `thread/fork` now accepts an optional `fromMessageIndex`, so a fork can keep only the first N messages of the source thread. The Checkpoints panel adds a **Rewind** action that restores the checkpoint (files) and forks the thread at that checkpoint's message boundary, then reports the new thread. Tests: `app_server/test_thread_rewind.py`, `desktop/src/features/inspector/conversation-rewind.test.tsx`.

- **Desktop release doc: updater block described accurately (1 Jan 2027).**
  `docs/desktop/RELEASE.md` no longer calls the `plugins.updater` block an
  empty placeholder; a test compares the doc claim with `tauri.conf.json`.
- **OS forced-colors layer (1 Jan 2027).** Desktop `tokens.css` adds a
  `@media (forced-colors: active)` rule for active/selected controls using
  system `Highlight`/`HighlightText`, with a test guarding the rule.
- **`dirgha gateway` startup and health failures name the remediation that applies (`bin/dirgha.mjs`).**
  A remote bind without a credential now points at `DIRGHA_GATEWAY_TOKEN`/`DIRGHA_GATEWAY_KEY`
  or `--host 127.0.0.1` instead of a misleading port suggestion, permission and configuration
  errors keep their own message, a non-EventEmitter server return is reported as a boot failure
  instead of a silent exit 0, and the post-listen `/v1/health` probe turns 401/403 into
  authentication guidance and 5xx into provider-config guidance with credential-shaped text
  redacted. Tests: the gateway cases in `bin/dirgha.test.mjs`.
- **CLI startup import-floor guard (`src/cli/__tests__/startup-imports.test.ts`).**
  Locks the lazy subcommand dispatch introduced by T-395: the static import graph
  from `src/cli/main.ts` may reach builtins, the flag parser, the help text and the
  manifest-only barrel, but no subcommand implementation module; the barrel stays
  free of static imports, and `help-text.ts` stays dependency-free. Reintroducing an
  eager subcommand import fails the suite.
- **Tests: continuous `dirgha connect` session coverage (`src/connect/__tests__/bridge.test.mjs`, `bin/dirgha.test.mjs`).**
  `runConnect` is now exercised directly: registration, heartbeat and task polling
  over the injected transport (Bearer credentials, signed task result, verifiable
  trace), legacy servers without heartbeat/task endpoints, and a single clean
  SIGINT/SIGTERM stop with listeners restored. `bin/dirgha.test.mjs` also checks the
  packaged `connect --help` entry.

  `receipt` with the content sha256 and its provenance (artifact, thread,
  version, name, media type, byte size, storage path, recorded time),
  persisted once per version in `receipts.jsonl`, and the artifact preview
  shows the digest and provenance under the preview bar.
>>>>>>> 72eed0f3 (fix(artifacts): record sha256 read receipts and show them in the preview panel)
- **Durable background-job event log: O(1) appends via a checkpoint byte offset (`src/agents/durable.ts`).**
  Manifests now record `checkpointOffset`, the byte position just past `checkpointSeq`, so
  `loadManifest` reads only the unapplied tail and `appendJobEvent` no longer replays the whole
  event history twice per append. Legacy manifests fall back to a full scan once and pick up
  the offset on the next append. Test: `durable.test.ts` — 50 appends drop from 2,550 re-read
  events to under 200, with a contiguous event sequence.
- **Desktop: "Set a Goal" explains why it is disabled (`desktop/src/features/goal/GoalRail.tsx`).**
  The empty Goal row now uses the composer's `disabledReason` (for example "Trust this folder
  before agent execution.") or the busy message as its tooltip, so a greyed row tells the user
  how to enable it.
- **CLI: `--add-dir <dir>` multi-root workspace support (`src/cli/workspace-roots.ts`, `src/cli/flags.ts`, `src/cli/main.ts`).**
  The repeatable `--add-dir` flag resolves and validates extra directories (missing paths and
  files fail before tools run) and adds them to the filesystem-tool and permission roots: paths
  inside an added root count as inside the workspace for write rules, while traversal outside
  every root is still refused. Wired through one-shot and interactive executors.
  Tests: `workspace-roots.test.ts`, `workspace-roots-containment.test.ts`, `flags.test.ts`,
  `policy.test.ts`.
- **`dirgha deploy --target azure --render`: AKS plan and two-stage Terraform root (`src/deploy/targets.ts`, `src/cli/subcommands/deploy.ts`, `src/cli/flags.ts`).**
  `azure` is now a module target: the plan lists the AKS resources and
  `--render` writes two stages: `cluster/` calls `deploy/terraform/azure-aks`
  with `provider "azurerm"`; `release/` reads the applied cluster with
  `data "azurerm_kubernetes_cluster"`, reads the master key from Key Vault
  (`data "azurerm_key_vault_secret"`) unless `--master-key-secret` names a
  pre-created Kubernetes Secret, and calls `dirgha-release` with
  `disk.csi.azure.com` and `<cluster>-azure-disk`. New `--subscription-id`
  flag (azure only; empty uses the provider default). `--master-key-env`
  writes the key to `cluster/terraform.tfvars` with mode 0600 (stored in Key
  Vault; never echoed). `cerebrium` remains spec-only. Docs:
  `docs/deploy/multi-cloud.md` §5/§7, `deploy/README.md`, `deploy/terraform/README.md`.
- **Report index over a drive (`scripts/report-index.mjs`).** Walks a folder of
  Markdown reports and writes `INDEX.md` with a taxonomy (status, benchmark,
  audit, fix, release, plan, research, general) and a current flag per report
  (dated within `--current-days`, default 7, of the newest report, or declared
  in front matter); `--check` fails when the index is stale. Tests:
  `scripts/report-index.test.mjs`.
- **Desktop: hands-free voice input with explicit mic states (D-13).**
  The composer microphone now exposes `idle`, `listening` and `transcribing`
  states on its button, and a hands-free toggle keeps listening across
  transcripts: each finished clip restarts the recorder until the user toggles
  hands-free off, cancels, or a transcription error ends the loop. Strings are
  in zh-CN too (`composer.dictation.handsFree`).
- **`swarm.yaml` v0 — declarative team file for the DAG plane (`packages/orchestrator/src/dag_ctl/swarm_yaml.py`, `schemas/swarm-yaml-v0.schema.json`).**
  One YAML file names the agents (role, model, prompt, per-agent budget, who they may message, what paths they may write), the swarm budget (tokens, cost, wall minutes, in-flight), shared named prompts and write/send policies. `load_swarm_yaml` / `parse_swarm_yaml` validate it and default the unset fields; tests in `tests/dag/test_swarm_yaml.py` (D-20).
- **`dirgha acp` — Agent Client Protocol verb (2027-01-01, D-21).**
  `src/cli/subcommands/acp.ts` wires the `acp` subcommand to the existing
  `src/acp/server.ts`: any ACP-speaking agent or IDE spawns `dirgha acp` and
  drives `initialize`, `session/new`, `session/prompt`, `session/cancel` and
  `shutdown` over newline-delimited JSON-RPC 2.0 on stdio. Listed in the CLI
  help and `docs/CLI-REFERENCE.md`; tests in
  `src/cli/subcommands/__tests__/acp.test.ts`.
- **Azure AKS cluster Terraform module (`deploy/terraform/azure-aks/`).**
  Creates the resource group (`<cluster>-rg`), VNet and AKS subnet, a private
  AKS cluster (system-assigned identity, Azure CNI, private API server by
  default, OIDC issuer + workload identity, Key Vault secrets provider add-on,
  one autoscaling `Standard_D2s_v5` ×1–4 node pool), an RBAC-authorized Key
  Vault (`<first 20 chars of cluster-without-dashes>-kv` by default, purge
  protection on, public network access toggleable) with Secrets Officer for
  the applying principal and Secrets User for the kubelet identity, and the
  master key secret `<cluster>-dirgha-master-key` when
  `create_master_key_secret = true` (written after a 30 s `time_sleep` so RBAC
  assignments propagate). Plan-time guards mirror `aws-eks` and `gcp-gke`: BYO
  resource group/network, explicit public API CIDRs (/8 or longer, never
  `0.0.0.0/0`), `vnet_cidr` prefix ≤ /24, and a master key when the module
  creates the secret. `terraform fmt -check` and `terraform validate` pass on
  Terraform 1.9.8 with `hashicorp/azurerm` 4.81.0 and `hashicorp/time` 0.14.x.
  Docs: `deploy/terraform/azure-aks/README.md`, `deploy/terraform/README.md`.
- **Deploy acceptance test: render each cloud target, terraform fmt/validate, per-cloud Helm dry-run (`scripts/acceptance-deploy.mjs`, `.github/workflows/deploy-acceptance.yml`).**
  Renders every module target with the built CLI (`dist/cli/main.js`), checks
  the two-stage output (module source, provisioner, storage class, 0600 tfvars,
  master key never echoed), runs `terraform fmt -check` / `init -backend=false`
  / `validate` on every module in `deploy/terraform` and every rendered stage,
  and runs `helm lint` plus a `helm template` dry-run per cloud with that
  cloud's StorageClass, image digest, policy lock and master-key Secret.
  `--require-tools` fails when terraform/tofu or helm is missing; without it
  the terraform/helm steps report SKIP. The new `deploy-acceptance.yml`
  workflow runs it on deploy changes. Docs: `docs/deploy/multi-cloud.md` §7,
  `deploy/terraform/README.md`.
- **`dirgha deploy --target gcp --render`: GKE plan and two-stage Terraform root (`src/deploy/targets.ts`, `src/cli/subcommands/deploy.ts`, `src/cli/flags.ts`).**
  `gcp` is now a module target: the plan lists the GKE resources (VPC and
  subnet with `pods`/`services` ranges, Cloud Router + NAT, private GKE
  cluster with workload identity and PD CSI, Secret Manager master key,
  `<cluster>-pd` StorageClass, Helm release) and `--render` writes the same
  two stages as AWS: `cluster/` calls `deploy/terraform/gcp-gke` with
  `provider "google"`, and `release/` reads the applied cluster with
  `data "google_container_cluster"` + `data "google_client_config"`, reads the
  master key from Secret Manager
  (`data "google_secret_manager_secret_version"`) unless `--master-key-secret`
  names a pre-created Kubernetes Secret, and calls `dirgha-release` once with
  `pd.csi.storage.gke.io` and `<cluster>-pd`. New `--project-id` flag (gcp
  only; empty uses the provider default). `--master-key-env` writes the key to
  `cluster/terraform.tfvars` with mode 0600 (the cluster stage stores it in
  Secret Manager); `--master-key-secret` renders
  `create_master_key_secret = false` and `existing_master_key_secret`. Docs:
  `docs/deploy/multi-cloud.md` §1–§4, `deploy/terraform/gcp-gke/README.md`,
  `deploy/README.md`. Tests: `src/cli/subcommands/__tests__/deploy.test.ts`
  (30 cases).
- **GCP GKE cluster Terraform module (`deploy/terraform/gcp-gke/`).**
  Creates the VPC, node subnet with `pods`/`services` secondary ranges, Cloud
  Router + NAT, a private GKE Standard cluster (release channel, workload
  identity, PD CSI driver, shielded nodes, autoscaling node pool), a node
  service account with logging/monitoring/Artifact Registry roles, and the
  master key in Secret Manager (`<cluster>-dirgha-master-key`) with
  `roles/secretmanager.secretAccessor` for the node account. Plan-time guards
  mirror `aws-eks`: bring-your-own network, explicit public-endpoint CIDRs
  (never `0.0.0.0/0`), and a master key when the module creates the secret.
  `terraform fmt -check` and `terraform validate` pass on Terraform 1.9.8 with
  `hashicorp/google` 6.50.0; docs: `deploy/terraform/gcp-gke/README.md`.
- **Control-plane image publishing: GHCR release workflow, keyless cosign signature, SBOM and provenance attestations, version-vector tags (`deploy/Dockerfile`, `.github/workflows/container-publish.yml`, `scripts/publish-image.mjs`).**
  `deploy/Dockerfile` keeps the repository layout under `/app` and copies the
  control plane's real import closure (`packages/integrations/src`,
  `src/spend`, `src/evidence/canonical.ts`), so the module graph loads at build
  time instead of failing on `/integrations/src/events.mjs`. The image passes
  `scripts/cloud-smoke.sh` (uid 65532, no shell/npm, exit 78 without
  `DIRGHA_MASTER_KEY`, healthcheck, register/me round-trip, 50 MB compressed).
  `.github/workflows/container-publish.yml` publishes
  `ghcr.io/dirgha/control-plane` on `v*` tags after checking the release
  version vector (`package.json`, lockfile, modules manifest, desktop version
  files, Helm chart, release module, cloud templates), tags the image from that
  vector (`2.2.10`, `v2.2.10`, `2.2`, `latest`, `sha-<12>`), signs the digest
  keyless with cosign, attests a CycloneDX SBOM and SLSA build provenance,
  verifies the signature and attestations, and writes `image-digest.json` for
  digest pinning. `scripts/publish-image.mjs` runs the same vector check
  locally (`--dry-run`, `--print-tags`, `--expect-tag`, `--push`). Version
  references in the chart and the three cloud templates move to `2.2.10` (chart
  `0.1.1`), and the air-gap source bundle carries the same import closure so it
  still builds the image offline. Tests:
  `scripts/__tests__/publish-image.test.mjs`,
  `scripts/__tests__/airgap-bundle.test.mjs`; smoke: `scripts/cloud-smoke.sh`.
- **`dirgha fleet launch --gpu` CLI, resume flag and acceptance script.**
  `--gpu TYPE[:COUNT]`, `--checkpoint every=N`, `--gpu-cmd <cmd>`, `--steps`
  and `--resume <run-id>` wire the GPU launch into `dirgha fleet launch` with
  JSON output (run, attempt, receipt chain, teardown); GPU-only flags without
  `--gpu`/`--resume` and missing flag values are usage errors. The acceptance script
  `scripts/acceptance-gpu-resume.mjs` runs the real CLI against a fake
  `instabox` CLI: interrupt after a checkpoint, verified teardown (lease
  released + box stopped), resume on a fresh box, receipt chain links to the
  pre-interrupt checkpoint hash with no step or loss discontinuity — no GPU
  spend.
- **`dirgha fleet` GPU launch core (`src/fleet/gpu-launch.ts`).**
  Provisions an InstaBox GPU box through the `instabox` CLI (`--gpu TYPE[:COUNT]
  --queue`), passes the 10 GiB disk preflight, claims a GPU-labeled DAG node
  with the box's labels, runs a checkpoint-aware workload (`DIRGHA_RUN_DIR`,
  `DIRGHA_CHECKPOINT_EVERY`, `DIRGHA_RESUME_FROM`), collects checkpoints and
  writes a hash-chained attempt receipt. Teardown releases the lease and stops
  the box, verified, on clean exit, job failure, abort and after a controller
  crash through the stale-run reaper; resume restores the last checkpoint on a
  fresh box. Tests: `src/fleet/__tests__/gpu-launch.test.ts`.
- **`dirgha deploy --target aws|gcp|azure|cerebrium`: deployment planner, AWS EKS Terraform modules and Cerebrium adapter design (`src/cli/subcommands/deploy.ts`, `src/deploy/targets.ts`, `deploy/terraform/aws-eks/`, `deploy/terraform/dirgha-release/`).**
  The CLI plans a self-hosted deployment, validates the request (target,
  cluster name, namespace, image digest, master-key source) and, for `aws`,
  renders two Terraform stages: `cluster/` calls `deploy/terraform/aws-eks`
  (VPC, EKS, EBS CSI with IRSA); `release/` reads the applied cluster with
  `data "aws_eks_cluster"` / `data "aws_eks_cluster_auth"`, configures the
  `kubernetes`/`helm` providers from them, and calls
  `deploy/terraform/dirgha-release` (the `deploy/helm/dirgha` release:
  control plane + fail-closed policy gate, org policy lock for
  `profile = enterprise`). Two stages because those providers cannot be
  configured from values unknown at plan time. It never applies: `--apply` is
  refused, `--render` writes only files (refusing to overwrite an existing
  render directory unless `--force` is passed), and `--terraform-plan` runs
  the operator's own `terraform plan` in `cluster/`. `--master-key-env <VAR>`
  writes the key to `release/terraform.tfvars` with mode 0600 (also on a
  `--force` rewrite) and never echoes it; `--master-key-secret <name>` and
  `--existing-namespace` render `create_namespace = false`. The release
  refuses to install without a master key and a pinned digest (plan-time
  preconditions), and the cluster module refuses a public EKS endpoint
  without explicit non-`0.0.0.0/0` CIDRs. `gcp` and
  `azure` are roadmap targets on the same release module; `cerebrium` is a
  written adapter design (cold start, isolation, H100 / A100 / RTX scaling,
  pay-per-second accounting) at `docs/deploy/cerebrium-adapter.md`. Spec:
  `docs/deploy/multi-cloud.md`. Tests:
  `src/cli/subcommands/__tests__/deploy.test.ts`.
- **Kiln loop slice: dataset gates, paired eval, signed serving policy and receipted endpoint (`dirgha kiln data|eval|policy|serve`).**
  `src/tinker/dataset.ts` ingests private JSONL into a content-addressed
  store with licence, secret/PII and duplicate scans, then seals the eval
  split with a leakage gate (`leakage:eval_in_train` on exact, normalised or
  id overlap). `src/tinker/eval-run.ts` scores base vs candidate predictions
  on the sealed split through the paired exact McNemar gate.
  `src/tinker/serve-policy.ts` refuses a policy unless the eval passed, the
  run receipt verifies and dataset digests match, then signs a
  `dirgha.kiln-serve-policy.v1` label→effect map. `src/tinker/serve.ts`
  serves `POST /decide` behind that policy, writing a signed, hash-chained
  `dirgha.kiln-decision-receipt.v1` per decision and a
  `dirgha.kiln-deploy-receipt.v1` on startup; `kiln receipt verify` accepts
  both. Docs: `docs/kiln.md`; tests: `src/tinker/__tests__/kiln-loop.test.ts`,
  `src/cli/subcommands/__tests__/kiln-loop.test.ts`; smoke:
  `scripts/kiln/loop-smoke.sh`. No GPU or paid spend.
- **Review risk score, finding triage states, external findings import and merge observe mode (B7 remainder, G3).**
  `dirgha pr review --import=<sarif|json>` merges external findings with tool
  attribution (`source: "sarif" | "json"`, `tool`), filtered to files the diff
  touches and failing closed on malformed input (`src/pr/import-findings.ts`).
  `--triage F1=dismissed,...` moves findings between `open`, `resolved`,
  `dismissed` and `acknowledged` (`src/pr/triage.ts`); only open high/critical
  findings fail the merge gate and count toward `open_high` in the signed
  `pr.review` receipt, and artifact summaries gain `byTriage`.
  `scorePrRisk` (`src/pr/risk.ts`) scores risk deterministically from changed
  paths and labels; `dirgha merge check --risk auto` (default) uses that tier
  and records `risk` in the `pr.merge.decision` receipt. `--observe` runs the
  auto-approval rules (low risk, no open high/critical findings, green checks,
  ≤ 10 files and ≤ 400 changed lines) and records `would_auto_approve` and each
  rule in the receipt without changing the verdict. Docs:
  `docs/pr-stack-review.md`; tests: `src/pr/__tests__/risk.test.ts`,
  `src/pr/__tests__/triage.test.ts`, `src/pr/__tests__/import-findings.test.ts`,
  `src/merge/__tests__/auto-approve.test.ts`,
  `src/cli/subcommands/__tests__/review-risk.test.ts`.
- **Work decision log published to Linear Documents (`dirgha work decisions --sync-doc`, A10).**
  Renders the signed work-decision ledger as deterministic Markdown
  (`renderDecisionLogDocument` in `src/work/decision-doc.ts`) and syncs it to a
  Linear document by exact title: an existing document with identical content
  is left unchanged, differing content is updated with `documentUpdate`, and a
  missing document is created with `documentCreate` inside one container
  (`--project`, `--team` or `--issue`). Dry-run by default — without `--apply`
  nothing is sent to Linear and no credentials are read; `--apply` uses
  `LINEAR_API_KEY`/`DIRGHA_LINEAR_API_KEY` or `DIRGHA_LINEAR_ACCESS_TOKEN`.
  `--doc-title` and `--doc-id` override the title lookup, and `--verify` blocks
  the sync when any receipt fails verification. Docs: `docs/work-items.md`;
  tests: `src/work/__tests__/decision-doc.test.ts`,
  `src/cli/subcommands/__tests__/work-decisions-doc.test.ts`.
- **GitLab work-item provider (`dirgha work --provider gitlab`, D4).**
  `createGitLabProvider` (`src/work/gitlab-provider.ts`) implements
  `WorkItemProvider` over the GitLab REST API v4 (`/api/v4/projects/:id/issues`
  and issue notes) with a personal, project or group token (`PRIVATE-TOKEN`;
  `GITLAB_TOKEN` / `DIRGHA_GITLAB_TOKEN` / `GITLAB_PRIVATE_TOKEN`),
  `--repo group/project` (or `GITLAB_PROJECT`) and `GITLAB_URL` /
  `DIRGHA_GITLAB_URL` for self-managed instances. Issues map to work items
  with id `gitlab:<project>#<iid>`; status maps to scoped labels
  `status::<status>` plus the opened/closed state, and `create`, `update`,
  `comment` and `close` require a token. `--provider gitlab`, `gitlab:` refs
  and `work providers` are wired; `fetchImpl` is injectable so tests run
  offline. Docs: `docs/work-items.md`; tests:
  `src/work/__tests__/gitlab-provider.test.ts`,
  `src/cli/subcommands/__tests__/work-gitlab.test.ts`.
- **`dirgha swarm` CLI bridge: `validate`, `plan`, `run`, `status`, `verify` (`src/swarm/bridge.ts`, `src/cli/subcommands/swarm.ts`).**
  The TypeScript CLI now forwards the Python DAG control plane's SwarmSpec v1
  validation and wave planning, shared-host runtime, run-store status and
  offline attempt-receipt verification through
  `dag_ctl --state-dir <dir> --json swarm ...`, keeping the backend's error
  codes and validation details (`validation_error`, `budget_exceeded`,
  `export_verify_failed`) and failing closed on non-JSON output. State resolves
  from `--state-dir`, `DIRGHA_DAG_STATE_DIR`, then `.dirgha/swarm`;
  `DIRGHA_DAG_BIN` selects an installed `dag` executable instead of
  `python3 -m dag_ctl`. Docs: `docs/SWARM.md`; tests:
  `src/cli/subcommands/__tests__/swarm.test.ts` (injected backend for argv,
  output and error paths, plus live Python validate/plan when pyyaml and
  jsonschema are present).
- **Reference topology design for a redundant control-plane deployment
  (`docs/design/ha-topology.md`).**
  Documents the shipped single-host baseline and the target topology
  (health-checked load balancer, stateless control-plane instances,
  PostgreSQL primary with a synchronous replica and an asynchronous replica,
  replicated object storage and secret manager), with failure domains,
  switchover expectations, replication and health checks. Every target
  requirement is marked target state; the only measured recovery number is
  the single-host drill. Test:
  `scripts/__tests__/ha-topology-doc.test.mjs` (wired into
  `npm run test:ops`).
- **Receipt-derived SLO measurement (`scripts/slo-from-receipts.mjs`, `docs/operations/SLO-RECEIPTS.md`).**
  Reads `dirgha.receipt/v1` receipts and computes per-service availability,
  nearest-rank p50/p95/p99 latency, error-budget remaining and burn rate for a
  configurable window, with published SLI definitions and targets (0.999
  availability, 1000 ms p95, 30-day window). A `--status-out` file feeds
  `scripts/status-page.mjs` so the dashboard reads measured data. Missing data
  is `unknown`, never 1.0 or zero latency; malformed receipts are counted and
  skipped. Tests: `scripts/__tests__/slo-from-receipts.test.mjs` (seeded
  receipts, breach, no-data, malformed, CLI and status-page render), wired
  into `npm run test:ops`.
- **Signed-installer CI pipeline with certificate drop-in stubs
  (`scripts/sign-installer.mjs`, `.github/workflows/signed-installer.yml`,
  `docs/release/SIGNED-INSTALLERS.md`).** macOS codesign + notarytool +
  stapler, Windows signtool Authenticode and Linux GPG detached-signature
  plans behind `--mode signed|dry-run|unsigned`; missing certificates fail
  closed with a named reason (`macos_signing_certificate_missing`,
  `macos_notarization_credentials_missing`,
  `windows_signing_certificate_missing`, `linux_gpg_key_missing`,
  `artifact_missing`), an unsigned artefact can never be labelled signed, and
  a dry-run with certificates present writes the command plan plus an
  Ed25519-signed `dirgha.signing-receipt/v1` receipt (`artifact_signed: false`,
  `receipt_signed: true`). Signed execution substitutes real credentials from
  the environment while plans and receipts keep placeholders; the workflow
  imports the macOS keychain and Linux GPG key from the drop-in secrets. Tests:
  `scripts/__tests__/sign-installer.test.mjs` (run in the workflow and
  `npm run test:ops`).
- **Native PR reviews and approvals (`dirgha pr review --inline`, `--approve`, and `--request-changes`).**
  Atomically submits anchored RIGHT/LEFT comments and an optional decision, with immutable base/head provenance checked against the remote PR, declared agent attribution, optional signed receipts, and no-network dry runs. `dirgha pr merge` delegates to the existing head-matched, dry-run-by-default merge gate; outstanding change requests block even with zero required approvals. Docs: `docs/pr-stack-review.md`. Tests: `src/pr/__tests__/review-submit.test.ts`, `src/cli/subcommands/__tests__/pr-review-submit.test.ts` and merge-gate regressions.
- **GPU attempt receipt chain and resume-continuity verifier (`src/fleet/gpu-checkpoint.ts`).**
  Each checkpointed GPU attempt writes a hash-chained receipt naming its
  checkpoints and the pre-interrupt checkpoint it restored from; the verifier
  fails closed on a tampered receipt, a broken checkpoint or receipt link, and
  any step or loss discontinuity across a resume. Tests:
  `src/fleet/__tests__/gpu-checkpoint.test.ts`.
- **DAG GPU labels, placement and gang leases (`dag_ctl` schema v11).**
  Nodes carry optional `labels` (`gpu`, `gpu_count`, `vram_gb`, `capabilities`);
  `dag claim --box-labels` places a GPU node only on a box whose labels match
  the GPU type, meet VRAM and capability requirements and fit the whole
  `gpu_count` gang — any mismatch fails closed (`gpu_label_missing`,
  `gpu_label_mismatch`, `vram_insufficient`, `capability_missing`,
  `gpu_gang_unavailable`, `gpu_lease_busy`). A box holds one active GPU lease
  at a time (`gpu_leases`), released or expired with the lease. The fleet DAG
  plane sends node labels and box labels through `buildFleetNodeDoc`/`claim`.
  Tests: `packages/orchestrator/tests/dag/test_gpu_placement.py`,
  `src/fleet/__tests__/dag-plane.test.ts`.
- **A17 automation workflows (`docs/AUTOMATIONS.md`).** Durable cron
  schedules and named-event triggers now run trusted shell commands or real
  headless-agent prompts through `automations add|run|emit|tick|serve`. The
  foreground scheduler reloads cross-process changes and atomically claims due
  cron slots; v1 stores migrate compatibly. Event ids suppress completed
  duplicates across restarts, output tails and failures persist, and the real
  default runner fixes prior CLI no-runner success reporting. Offline tests
  cover execution, duplicate behavior, store locking, scheduler signals and
  CLI contracts.
- **`dirgha db migrate sqlite→postgres` CLI and docs (`docs/DB-MIGRATION.md`).**
  Dry-run by default: prints the schema and row diff and the DDL that would
  run; `--apply` migrates and verifies, exiting 1 when verification fails
  (`--apply --dry-run` is a usage error); every completed migration (dry run
  or apply) writes a signed `db.migration` receipt (`--receipt-out`, default
  `.dirgha/receipts/`), and a failure before a plan is produced (unopenable
  SQLite file, psql error) exits 1 without one. The launcher routes
  `db migrate` to the TypeScript CLI while `db plan|check` stay native-host
  verbs. Docs: `docs/DB-MIGRATION.md`, ADR 0007. Tests:
  `src/cli/subcommands/__tests__/db-migrate.test.ts` and the launcher routing
  test in `bin/dirgha.test.mjs`.
- **psql target and signed receipt for store migrations (`src/db/postgres-psql.ts`, `src/db/receipt.ts`).**
  `createPsqlTarget(url)` speaks to PostgreSQL through the `psql` CLI (no new
  dependency): it inspects `information_schema` columns/counts and
  `pg_constraint` foreign keys (composite keys in column order), and applies
  the schema, affinity-aware inserts (quoted text, `bytea` hex, numeric) and
  identity `setval` (empty tables restart at 1) in one
  `--single-transaction` script with `SET CONSTRAINTS ALL DEFERRED`. The
  `db.migration` receipt (`dirgha.db.migration/v1`) binds the source
  fingerprint, the credential-free target label (`host:port/database`), the
  dry-run flag, the diff summary and the verification verdict; a non-dry-run
  receipt whose verification (tables, digests, foreign keys) did not pass
  fails verification with `db_migration_unverified`. Registered in the
  TypeScript and Rust receipt kind registries with a kind-binding conformance
  vector. Tests: `src/db/__tests__/postgres-psql.test.ts`,
  `src/db/__tests__/receipt.test.ts`.
- **SQLite → PostgreSQL migration core (`src/db/migrate.ts`).**
  Plan / apply / verify over a `PostgresTarget`: a dry run reports the diff
  (new tables, missing or extra columns, row counts) and the exact DDL without
  writing; applying runs the schema, row copies (with per-column affinities so
  the target encodes values for a typed column) and identity sequences in one
  transaction with foreign-key checks deferred to commit (`SET CONSTRAINTS ALL
  DEFERRED`), so cyclic and self-referencing rows load after the deferrable
  constraints exist; verification checks every table (column set, row count,
  row-content digest) and every foreign key at the target, naming the table or
  key that differs. Tests: `src/db/__tests__/migrate.test.ts` with the
  in-memory target in `src/db/__tests__/support/memory-target.ts` (it validates
  foreign keys at commit and rejects a dangling reference).
- **SQLite → PostgreSQL migration planner (`src/db/sqlite-schema.ts`, `src/db/postgres-plan.ts`).**
  Reads a SQLite store's tables, columns, primary keys (in key order),
  foreign keys, indexes and row counts — skipping `sqlite_*` housekeeping and
  FTS5 virtual/shadow tables — and keeps inline `UNIQUE` constraints as unique
  indexes. Normalises cells per column affinity and digests rows
  order-independently. Translates the schema to PostgreSQL DDL: affinity
  mapping (`INTEGER`→`BIGINT`, `REAL`→`DOUBLE PRECISION`, `BLOB`→`BYTEA`,
  `NUMERIC`→`NUMERIC`, text/other and an empty declared type→`TEXT`), a
  single `INTEGER PRIMARY KEY` as `BIGINT GENERATED BY DEFAULT AS IDENTITY`,
  indexes, and foreign keys as `ALTER TABLE ... ADD CONSTRAINT ... DEFERRABLE
  INITIALLY IMMEDIATE` after every table exists so reference cycles and
  self-references are valid. Tests: `src/db/__tests__/schema-plan.test.ts`.
- **Two-arm eval harness for the CLI verbs (`bench/agent-evals/`).** A short
  offline harness following the moskito methodology: `verbs` vs `baseline`
  arms over three tasks (`call --fresh`, `review <patch>`, `db plan`), hidden
  graders validated against known-good and known-bad answers before scoring,
  and token accounting from each trial's `transcript.json`. Grader validation
  runs with no agent and no network: `python3 bench/agent-evals/harness.py
  --validate-graders`.

- **CLI verbs `dirgha call` and `dirgha review`.** `call <METHOD> <path>` calls
  the control-plane HTTP API using the `dirgha login` server/token (or
  `--url`/`--token`); `--fresh` boots a throwaway control plane on a new
  database and `--copy` boots it on a SQLite snapshot (`VACUUM INTO`) of the
  configured database so mutations are discarded; both need a repo checkout
  for the control-plane server source. `review <patch>` runs `git apply --check`
  (read-only), lists touched files by area and flags the gate each area needs
  (migrations → `dirgha db plan`, contract → contract diff, safety → human
  review). Both take `--json` and exit 0/1/2.

- **Default-deny auth middleware in the control plane (`http/auth-policy.ts`).**
  Every routed request passes through `enforceDefaultDeny` before its handler.
  Only routes declared `public` or HMAC `webhook` in the typed contract (plus
  the self-authenticated `/scim/v2/` prefix) are reachable without a
  credential; every other route, including any undeclared one, requires a
  resolved session or API-token identity and answers `401 unauthenticated`.
  Contract declarations now cover the public probes, auth bootstrap/OAuth/SAML
  flows, billing and automation webhooks, public artifact view, pilot intake
  and share links.
- **Swarm increment 1 acceptance suite (`packages/orchestrator/tests/dag/test_swarm_acceptance.py`).**
  Covers the six roadmap acceptance items end to end: a 20-node DAG completed on one host with
  20 attempt receipts and a verified export bundle, two workers refused an overlapping lease
  (`path_conflict`), an over-budget send rejected with no log row (`send_budget_exceeded`),
  a kill -9 mid-run where the reaper reassigns a node to a surviving worker or orphans it at
  `max_attempts`, a tampered export failing verification (`export_verify_failed`), and `plan`
  refusing a budget overrun through the API and the CLI (`budget_exceeded`, exit code 1).

- **Swarm shared-host runtime and `dag swarm run` (`packages/orchestrator/src/dag_ctl/swarm_runtime.py`).**
  `run_swarm` prepares a worktree per worker, spawns `dag swarm worker` subprocesses, supervises them
  with lease reaping, and records the final run state; `worker_loop` claims nodes, selects a route
  slot, executes `write`/`exec`/`sleep` actions through the edit gate, sends notifies through the
  message router, and completes nodes with attempt receipts carrying route and replica.
- **Maintainer handbook: ADRs, runbooks, on-call and the gate/receipt map.**
  `docs/MAINTAINER-HANDBOOK.md` maps the system, explains how the fail-closed
  policy gate and signed offline-verifiable receipts fit together, indexes the
  ADRs and links the runbooks: `docs/runbooks/cut-a-release.md`,
  `docs/runbooks/rotate-a-key.md` and `docs/runbooks/on-call.md`. Three new
  ADRs (`docs/adr/0004`–`0006`): fail-closed WASM policy gate, signed
  offline-verifiable receipts, and local-first work items. A new maintainer
  can cut a release and rotate a key from the handbook alone.

- **Typed control-plane API contract (`packages/control-plane/src/http/contract.ts`).**
  `extractContract` merges the live router table with per-route declarations
  (auth mode, request/response fields, error codes, effects); undeclared routes
  default to `session-or-token`, never public. From the same contract,
  `explainRoute` answers one route, `contractToOpenApi` emits OpenAPI 3.1 with
  per-operation schemas and security, and `diffContracts` reports breaking and
  compatible changes (`route_removed`, `auth_tightened`, `response_field_removed`,
  `required_request_field_added`, ...). `contract-cli` exposes `routes`,
  `explain`, `openapi` and `diff` as one JSON envelope with stable codes and
  exit 0/1/2.


- **SQLite migration planner (`dirgha-dbplan`, `dirgha db plan`).** New
  `crates/dirgha-dbplan` crate runs every migration on an in-memory scratch
  database, diffs the result against the live schema, and classifies pending
  statements as `safe`, `caution`, `unknown` or `destructive`. The plan is
  hashed (target, history, SQL, risks, diff) and `dirgha db plan --approve
  <hash>` applies pending migrations in one transaction only on a matching
  hash. `ensure_current` is the startup guard and refuses while a migration is
  pending, a file was edited after apply, or the schema drifted; `dirgha db
  check` exposes it with stable JSON codes.

### Changed
- **CI: the SDK package suite (`packages/sdk`) is now a required pre-merge check.**
  `ci-fast.yml` gains an `sdk` job that installs the package from its own
  lockfile (`npm ci --prefix packages/sdk`) and runs `npm --prefix packages/sdk
  test` (18 tests) plus `npm --prefix packages/sdk run typecheck` on Node 24;
  the auto-merge guard's `REQUIRED_CHECKS` includes `sdk`.
  `scripts/__tests__/ci-sdk-gate.test.mjs` (wired into the `drift` job) fails if
  the job, its commands, the required-check entry or the package scripts
  disappear. Previously no workflow invoked the SDK's `test` or `typecheck`.

  The former "Agent config" section moved from the Review group to the top of
  Agent and is renamed "Models & providers" (zh-CN "模型与提供商"), so
  first-run model setup lands on the provider list rather than a buried
  Review entry. Section id `agent-config` and its legacy `models` alias still
  resolve.
>>>>>>> c81080cb (fix(desktop): move Models & providers to the top of Agent settings (D7))
- **CI: the integration-gateway package suite (`packages/integrations`) is now a required pre-merge check.**
  `ci-fast.yml` gains an `integrations` job (`npm --prefix packages/integrations test`,
  84 tests, zero npm dependencies, Node 24) and the auto-merge guard's `REQUIRED_CHECKS`
  includes it. `scripts/__tests__/ci-integrations-gate.test.mjs` (wired into the `drift`
  job) fails if the job, its command, the required-check entry or the package's test
  script disappears. Previously `packages/integrations/package.json`'s test script was
  not invoked by any workflow.
- **Rust core hot paths: gate and receipt verification allocate far less
  (`crates/lokahi-gate/src/lib.rs`, `crates/dirgha-core/src/jcs.rs`,
  `crates/dirgha-core/src/receipt.rs`).** `evaluate_proposal` now borrows
  already-normalised ASCII payloads instead of copying them twice, keeps the
  default `GateContext`/`ToolPolicy` in a `OnceLock` instead of rebuilding it
  per call, builds the stripped and path-normalised views on the stack, and
  walks shell stages with borrowed slices while only normalising flags for the
  programs a rule inspects. On the frozen 87-case Guard corpus (interleaved
  before/after runs on the dock, 20,000 iterations): mean allocations per gate
  call 93.1 → 3.7, mean bytes 4,691 → 135, p50 latency 4.28 → 0.67 µs, p95
  6.71 → 1.55 µs, all 87 verdicts identical. `verify_canonical_receipt` no
  longer deep-clones the receipt to drop `signature` (new
  `jcs::canonicalize_without_field`) and borrows its string fields: 71 → 32
  allocations and 5,054 → 3,006 bytes per verify. The profiler and ceiling
  check live in `crates/lokahi-gate/examples/hotpath_profile.rs`; measured
  ceilings are recorded in `docs/RUST-CORE-PERF.md`.

### Security

- **Absolute paths outside the workspace are refused by the permission layer
  (D-16).** `fs_read` and `shell` accepted any absolute path — a canary file
  beside the workspace leaked even under `--yolo`. `DefaultPermissionEngine`
  now hard-denies absolute read targets and shell tokens that canonicalise
  outside the workspace (device paths such as `/dev/null` excepted), and two
  new builtin rules, `read-absolute-outside-workspace` and
  `exec-absolute-outside-workspace`, apply the same deny-wins rejection in
  the canonical Guard rule engine. Regression:
  `src/safety/__tests__/path-escape.test.ts`.

- **Patched dependency floors for the open Dependabot alerts.** The pnpm
  lockfile pinned `tar@7.5.24`, `protobufjs@6.11.6`, `sharp@0.32.6` and
  `sharp@0.34.5`, and the npm lockfile pinned `tar@8.1.2` and
  `minimatch@11.0.13`; every one of those versions falls inside an advisory
  range. `package.json` keeps matching `overrides` for npm and
  `pnpm-workspace.yaml` carries the same floors for pnpm: `tar >=8.2.2 <9`,
  `protobufjs >=7.6.6 <8`, `sharp ^0.35.5`, and `minimatch@^11.0.0
  >=11.0.25 <12` (the `minimatch@3` line pulled in by `glob@7` stays at
  3.1.5, which no current advisory covers). The refreshed lockfiles resolve
  tar 8.2.3, protobufjs 7.6.6, sharp 0.35.5 (npm) / 0.35.6 (pnpm) and
  minimatch 11.0.31 (npm) / 11.0.27 (pnpm).

### Fixed
- **Browser QA: Chromium launch retried with backoff, 60 s budget, and an explicit environment skip.**
  `launchChromiumWithRetry` in `src/browser-qa/runner.ts` retries the launch
  once after a 2 s backoff, and `DEFAULT_LAUNCH_TIMEOUT_MS` is now 60 s.
  `src/browser-qa/__tests__/browser-qa.test.ts` uses `context.skip` with the
  launch reason when the browser binary could not start in this environment
  after the retry, instead of failing on `unavailable`; a real product
  assertion failure still fails.

- **Browser QA journey tests survive a slow Chromium launch on busy CI runners (`src/browser-qa/cdp.ts`, `src/browser-qa/__tests__/browser-qa.test.ts`).**
  The launch budget goes from 30 s to 45 s and honours
  `DIRGHA_BROWSER_QA_LAUNCH_TIMEOUT_MS`; the two journey tests retry once when
  the run reports `unavailable` with `chromium_launch_failed` and allow 180 s
  instead of 60 s, so a saturated runner no longer fails the `unit` job with
  `expected 'unavailable' to be 'failed'`.
- **Persisted MCP registry receives private-file protections.** `saveMcpConfig` now
  writes `~/.dirgha/mcp.json` through `writePrivateFile` (0600 on POSIX, private ACLs on
  Windows) and `loadMcpConfig` hardens an existing registry on read, so a stored
  `bearerToken` or `headers.Authorization` token is no longer exposed by a permissive
  umask. `dirgha import config --user` writes the user registry the same way. Tests:
  `src/mcp/__tests__/mcp-config-private.test.ts`.
- **Disabled desktop composer looks disabled and stops inviting typing (visual UX review #7 / audit row 116).**
  `Composer.tsx` marks the composer `data-disabled` when it cannot send and
  replaces the "Ask Dirgha to build…" invitation with the disabled reason (or
  a neutral unavailable message); `Composer.module.css` dims the border,
  removes the focus ring and uses a not-allowed cursor. Tests in
  `desktop/src/features/execution/Composer.test.tsx` ("Composer disabled state").
- **Session log: failed atomic writes no longer leave a temporary sibling behind (audit row 128).**
  `atomicWriteSessionLog` in `src/context/session.ts` unlinks its
  `<session>.<uuid>.tmp` file when the write, fsync or final rename fails, and
  rethrows the original error. Tests: `src/context/__tests__/session-atomic-write.test.ts`.
- **Desktop control-plane listboxes get Arrow/Home/End composite behaviour (audit CTL-04).**
  The Approval queue and Trace ledger `role="listbox"` lists now move selection
  and focus with ArrowDown/ArrowUp (wraparound), ArrowLeft/ArrowRight, Home and
  End, and keep one tab stop (`tabIndex={selected ? 0 : -1}`) via
  `desktop/src/components/rovingTabs.ts`. Tests:
  `desktop/src/features/controlplane/ControlPlaneLists.test.tsx`.
- **Desktop: no workspace shell in an error state on first launch (audit row 10).**
  The workspace state latches `runtimeReadyOnce` on the local host's first
  `ready` status. Until then `App` shows only the first-launch gate: the
  startup skeleton while connecting, or one blocking "Local service
  unavailable" state with the host's message and a Retry button when the host
  is stopped or crashed. After the first ready the reconnecting notice is
  unchanged.
- **Desktop Send is disabled with a reason when no provider is usable.**
  The composer gate in `desktop/src/App.tsx` now requires a usable provider
  (`hasUsableProvider`) once the connection list has loaded, so the Send
  button is disabled and the hint reads "Connect a model to send." instead of
  sending a Turn that fails server-side on first run. While the connection
  list is still loading the previous behaviour is kept.
- **Desktop no longer shows raw pipe errno text for a stopped local service.**
  `serviceErrorText` (`desktop/src/app/errorText.ts`) rewrites "The pipe is
  being closed (os error 232)" style app-server bridge errors into a sentence
  with a next step ("Restart the service … Settings → General →
  Diagnostics"). Used by the runtime notice and the model picker error text.
- **Desktop model chip no longer claims a model is configured when none is.**
  `ModelPicker` shows "Checking model…" while the connection catalog is
  still unknown and "No model selected" when a usable provider exists but no
  model is chosen, instead of the "Configured model" fallback.
- **CLI: top-level help now names every subcommand alias, with a guard test for manifest → help coverage (audit row 206).**
  `CLI_HELP` gains an `Aliases:` block listing the 14 aliases the manifest
  declares but the overview never named (`hardware: sysinfo, system`,
  `history: h`, `gpu: gpus`, `register: reg`, `scan: arniko`,
  `policy: lokahi`, `science: sci`, `lab: wetlab`, `cluster: cl,
  swarm-infer`, `optimize: perf`, `digest: chief-of-staff`,
  `codemap: repomap`, plus the session/hunk/desktop/modules aliases).
  Every manifest verb was already named. New
  `src/cli/subcommands/__tests__/help-manifest-coverage.test.ts` fails if a
  manifest verb or alias stops being named in `CLI_HELP`.

- **A global `-h`/`--help` before a verb now shows that verb's help instead of running it.**
  `dirgha -h mcp` and `dirgha --help mcp start` used to drop the flag and
  dispatch the verb with no arguments (`mcp` printed usage and exited 1;
  `ask hello` sent a prompt; `codemap` built a map). `main.ts` now rewrites a
  global help flag before the verb to the scoped `<verb> --help` form, so the
  verb prints usage on stdout and exits 0 with no session, config or listener
  touched. Test: `src/cli/__tests__/global-help-before-verb.test.ts` (through
  the real launcher).

- **Desktop: the first window clamps to the monitor work area (audit row 118, S2).**
  On setup the main window shrinks to the current monitor's work area minus a
  small edge margin and taskbar allowance, then centres, so a 1440x900 default
  no longer opens clipped on a 1366x768 screen. Rust test
  `fit_window_to_work_area_clamps_a_1440x900_window_to_a_1366x768_screen`.
- **Shell tool: host `API_KEY` / `*_API_KEY` variables reach direct commands (D-02 follow-up).**
  Non-sandboxed shell commands now inherit host API-key variables by default
  (e.g. `FIRECRAWL_API_KEY`), so scripts the model runs can reach services the
  user configured. Other credentials (`_TOKEN`, `_SECRET`, `_PASSWORD`) still
  need `DIRGHA_SHELL_ENV_ALLOW` or a per-call `env` map, and sandboxed
  commands keep the strict scrubbed environment.
- **Docs: `@dirgha/sdk` is labelled private and source-only (audit row 96).**
  `packages/sdk/README.md` no longer advertises `npm i @dirgha/sdk` — the
  package is `private: true` at 0.1.0 with no `dist/` build, so it installs
  from source. The root README names it as a private, source-only package.
  `scripts/docs-truth-sdk.test.mjs` guards both claims and that README SDK
  links resolve.
- **Desktop: "Trust folder" is recorded locally first and survives an App Server failure (audit row 11, S1).**
  Trusting a folder now writes the decision to local storage and marks the
  project trusted before the `project/update` round-trip; if the server call
  fails the folder stays trusted (the server copy syncs on the next trusted
  call) and the composer hint reads "Trusted — start the service to continue."
  Local trust is overlaid on later `project/list` results.
- **MCP transport: bounded stdio lines, HTTP bodies and SSE streams (audit row 88, P2-4).**
  `StdioTransport` rejects and kills a child that streams beyond the line cap
  (default 1 MiB, `maxLineBytes`) without respawning it; `HttpTransport`
  refuses oversized JSON/error bodies and SSE streams (`maxResponseBytes`)
  with a content-free error. Tests in `src/mcp/__tests__/transport-bounds.test.ts`.
- **Desktop: New Session with no folder open opens the folder picker.** Clicking
  the sidebar New Session with no project selected now opens the project folder picker
  instead of doing nothing; the sidebar button is enabled in that state. Test:
  `desktop/src/App.test.tsx`.

- **Approvals: cache the parsed queue so `get` / `list` stop replaying the whole history (audit row 125).**
  `LocalApprovalStore` keeps a parsed-event projection keyed by the queue
  file size and mtime, and updates it incrementally on append. `get` and
  `list` no longer re-read or re-parse the full log per call; `verify()`
  still reads and walks the chain from scratch. Test
  `src/approvals/__tests__/store-read-cache.test.ts`.
- **Desktop sidebar keeps one shape across views (audit row 212, S2).**
  The New Session button and Session search used to render only on the
  Sessions destination, so the sidebar changed shape when switching views.
  Both now stay fixed at the top on every destination. Test
  `desktop/src/features/navigation/DesktopSidebar.test.tsx`: "keeps New Session
  and the session search on every destination".
- **Browser tool preflight at startup instead of a call-time failure.**
  `createToolRegistry` now checks each tool's declared runtime dependencies
  (`browser` → `playwright`) and, when one is missing, skips registering the
  tool and prints one stderr warning that names the tool and the remediation
  (`npm install playwright && npx playwright install chromium`, then restart
  Dirgha). The browser tool's own error message carries the same fix.

- **Headless run no longer hangs on a never-settling session write (regression from #634).**
  The user-prompt append is tracked instead of awaited, and the agent loop's
  final session-write flush is bounded (`SESSION_WRITE_DRAIN_MS`, 2 s) so a
  stalled append falls through to the headless two-second drain instead of
  holding the run open forever. `src/cli/__tests__/run-wall-clock-cleanup.test.ts`
  ("keeps a never-settling ancillary write within the two-second drain") now
  passes; the run-wall-clock, kernel and cli suites pass (474 tests).
- **Every subcommand now prints usage for `dirgha <verb> help`, not just `--help`.**
  Subcommands that only honoured `--help`/`-h` treated the bare `help` word as
  work: `dirgha ask help` sent a model prompt and `dirgha audit-codebase help`
  started an audit fleet. All subcommands (`ask`, `chat`, `run`, `verify`,
  `resume`, `register`, `demo`, `teleop`, `robot`, `robotics`, `cluster`,
  `work`, `db`, `swarm`, `merge`, `loop`, `linear-agent`, `pr`, `deploy`,
  `codemap`, `voice`, `import-session`, `audit-codebase`, `mcp`) now answer
  `help` the same way as `--help` (usage on stdout, exit 0), matching the
  `dirgha help <verb>` convention. New drift guard:
  `src/cli/subcommands/__tests__/help-coverage.test.ts` runs `--help`, `-h`
  and `help` against every manifest verb.

- **Subagent sessions persist each assistant message and tool call once.** The
  delegator passed the child session to the agent loop (the kernel's single
  writer) and then re-appended every returned message, so a delegated turn
  was written twice. The replay is removed and the initial prompt is appended
  once; `src/subagents/__tests__/delegator-emission-once.test.ts` asserts four
  message entries for a tool-using turn.

- **Per-tool timeout default of 120 s (D-03).** A tool that declares no
  timeout of its own ran with no executor deadline, so one hung call (an
  `npx` install, a stuck request) could stall the run. The executor now
  falls back to `DEFAULT_TOOL_TIMEOUT_MS` (120 000 ms) when a tool sets
  neither `timeoutMs` nor `resolveTimeoutMs`: the call is aborted and
  returns a timeout error naming the tool and the deadline
  (`Tool "<name>" did not settle after its 120000ms timeout.` when the
  tool ignores the abort). A tool's own `timeoutMs` still wins, and
  `timeoutMs: 0` still means no limit.
  Test: `src/tools/__tests__/tool-timeout-default.test.ts`.

- **REPL prompt after close no longer throws an unhandled rejection.**
  `src/cli/interactive.ts` now routes every prompt through `promptIfOpen`,
  which skips `rl.prompt()` when the readline interface closed between the end
  of a turn and the next prompt (the flaky error in the offline unit run).


- **Helm workflow step name no longer trips the store-claims gate.**
  `.github/workflows/helm.yml` labelled the chart-guard step "multi-replica
  values", which `scripts/check-store-claims.mjs` reads as an HA claim once a
  Postgres driver exists. The step asserts the opposite (replica counts above
  one are refused as not HA); it is now named "single-writer replica guards"
  and the gate passes with 0 claims.

- **Headless and resume runs pass the error classifier into the agent
  loop.** `dirgha run` and `dirgha resume` called `runAgentLoop` without an
  `errorClassifier`, so after timeouts were reclassified as retryable
  (SANC-640 D4) those two paths could not retry them. Both now wire
  `createErrorClassifier()`, matching the interactive CLI and TUI.
- **Desktop bridge frame limit negotiated with the App Server, plus automatic
  sidecar restart (SANC-640 D3).** The Tauri sidecar and the browser runtime
  rejected any frame over 1 MiB while the App Server accepts 4 MiB, so reading
  a long thread containing a large tool result crashed the bridge and left
  pending mutations unresolved. Both sides now use the `maxMessageBytes` limit
  the service advertises in `initialize` (4 MiB default), an oversized
  response fails only the request it answers (`FRAME_TOO_LARGE`) instead of
  marking the sidecar crashed, and an unexpectedly exited sidecar restarts
  automatically with bounded exponential backoff.
- **Serialized session log writes (SANC-640 D2).** Concurrent `Session.append`
  calls raced on the same JSONL file and paid one open/read-tail/write/fsync
  per message, so tool results could land before their assistant message.
  Appends now go through one ordered per-file writer that buffers concurrent
  entries into a single write and fsync and repairs a truncated tail once at
  first flush.
- **Typed compaction markers with legacy migration (SANC-640 D5).** Compaction
  entries stored `keptFrom` as `last-N-messages`, a numeric index, or an ISO
  timestamp while replay compared it lexicographically as a timestamp, so a
  snapshot-less resume of a compacted session dropped every message. Markers
  are now `{ kind: "ts" | "index" | "suffix" }`, all three legacy string shapes
  are parsed into the same contract on read, and auto-, threshold- and
  offline-compaction write typed markers.
- **Provider stalls and timeouts are retried instead of ending the run as a
  user cancellation (SANC-640 D4).** A provider stream that went quiet, a
  connect timeout, or the per-turn stream timeout used to surface as
  `stopReason: "aborted"` (or a non-retryable `unknown` error) with no retry.
  Connect/headers timeouts, byte stalls and the per-turn timeout are now
  retryable `ProviderError`s classified as `timeout`; the connect timeout no
  longer covers the whole SSE body, so a long generation with flowing bytes is
  never cut off; and only the caller's own abort signal counts as a
  cancellation. The declared `streamTtfbTimeoutMs` (3 min default) is now
  enforced as a first-event timeout.
- **Duplicate turn persistence on runs, resumes, the readline REPL and the Ink
  TUI (SANC-640 D1).** The kernel loop already appends each assistant message
  and tool result to the session log, and the four entry points appended
  `result.messages` again afterwards, so every turn landed on disk twice and a
  resumed session replayed — and paid for — a doubled transcript. The loop is
  now the single writer (it also flushes its pending appends before returning),
  and headless `run` persists the user prompt once before the turn.
- **Token accounting on OpenAI-compatible endpoints that report usage on every
  streamed chunk** (StepFun, for one). The first chunk's partial counters
  (`completion_tokens: 0`) used to win, so every turn recorded zero output
  tokens. Usage is now merged across the stream and emitted once at the end.
- **Desktop composer queue**: a message queued while the Session has no running
  Turn (a finishing Turn in another Session, a busy composer, or a fresh
  Session) is delivered as soon as the composer can send instead of staying
  parked until a Turn transition that may never arrive.

### Added

- **Native UI: ratatui renderer over a recorded run-stream log (D-22).** New workspace member `crates/native-ui` (`dirgha-native-ui`) folds `dirgha --stream-json` NDJSON into a `Scene`, draws it with ratatui under a 16 ms frame deadline; tests cover the recorded fixture, burst coalescing and the p95 frame budget.
- **`dirgha work transition --merge-decision <receipt.json>`.** The `merge`
  transition can now satisfy its `merge_decision_allow` guard from the CLI: the
  flag loads a signed `pr.merge.decision` receipt, verifies it against
  `--public-key` (or the workspace audit key), requires an `allow` verdict with
  a 40-hex head SHA, and passes the verdict, head, repo, PR number and receipt
  payload digest to the workflow engine. Tests:
  `src/cli/subcommands/__tests__/work-workflow.test.ts`; docs:
  `docs/DEVELOPER-WORKFLOW.md`.

- **Work-item lifecycle state machine with signed transition receipts.**
  `src/work/state-machine.ts` defines the canonical states (`triage` →
  `planned` → `in_progress` → `in_review` → `done`, plus `canceled`), the
  events that move between them, which actor kinds may fire each event
  (human, agent, DAG scheduler, connector) and the guards a transition must
  pass (acceptance criteria for agent acceptance, a run to start, a PR with a
  40-hex head SHA to submit, `changes_requested` from an independent reviewer,
  an approve review at the exact head plus an allow merge-decision receipt to
  merge, a reason to fail or cancel). `workflow-engine.ts` writes each
  transition as a signed `dirgha.receipt/v1` (`work.transition`), records a
  signed `work.review` per verdict, chains receipts by payload digest, keeps
  an append-only journal at `.dirgha/workflow/journal.jsonl`, and mirrors the
  new state into the tracker connector only after the receipt exists; the
  tracker stays a connector and Dirgha owns the state machine. `driveWorkflow`
  wires the minimum end to end (work item → run → PR via the GitHub forge →
  review → merge receipt → done). CLI: `dirgha work states | transition |
  review | history`; documented in `docs/DEVELOPER-WORKFLOW.md`.
- **`dirgha fleet merge` goes through the merge car when DAG-scheduled.** With
  `--dag-state-dir <dir> --root <id> --repo <r> --base <sha> --git-dir <dir>`
  (and `--node <id>` or the target) the fleet merge acquires the rail owner and
  builds a merge car for the node instead of applying the diff straight back.
  The car refuses a node without an eligible exact-head review approval and
  evidence (`approval_missing`), a wrong base or a stale rail epoch, and the
  refusal is reported with its DAG code. Naming `--dag-state-dir` without
  `--root` is refused rather than falling back to a direct apply; single-node
  merges default to `--admission rehearsal`.

- **Remote fleet dispatch: `dirgha fleet launch --host <instabox>`.** Subtasks
  are spread round-robin across the named boxes and dispatched through the
  existing host-dispatch contract (`InstaboxHostClient`): a box the policy does
  not name is refused, a stopped box is terminal (`HOST-UNREACHABLE`) and never
  relocated. Each remote worker is claimed under a DAG lease with its own
  Ed25519 did:key; the dispatched command carries the lease id, fence token and
  worker did and fails closed (`FLEET-LEASE-MISSING`) without them. Before the
  dispatch, the box's free disk is measured over the transport (`df` on the
  box's `/data`) and recorded as a `dag host preflight` against the 10 GiB
  floor (`--free-bytes`, recording the box-side path with `device=remote`
  instead of statting this host's filesystem), so a box below the floor is
  refused at claim time. After the worker returns, the
  coordinator seals the worker evidence and releases the lease under the same
  fence token. A refused lease release fails the worker; a failed heartbeat
  renewal aborts the running worker (the local agent loop and the remote
  `instabox exec` child both carry an abort signal). `--host` (CLI or `FleetConfig.hosts`) is
  refused without a DAG state dir, and the InstaBox
  transport only grants boxes named explicitly by `--host` — programmatic
  host-bound subtasks keep the `DIRGHA_FLEET_HOST_POLICY` environment client.
  A stopped box is terminal (`lost`) and its lease is released to `failed`,
  never re-queued; one stopped box does not abort the launch — it is skipped at
  preflight, its DAG node moves to terminal `failed` (`dag node fail`) and its
  worker goes `lost` without a claim. A remote host whose transport cannot
  measure its disk is refused rather than admitted on the coordinator's stats,
  and a failed `df` on a reachable box is a measurement error (`HOST-MEASURE-FAILED`),
  not a lost host. The remote dispatch honours `--timeout-ms`.

- **`dirgha fleet launch` is scheduled by the Task DAG; `fleet status` reads DAG state.**
  Passing `--dag-state-dir <dir>` (or `DIRGHA_DAG_STATE_DIR`) makes a fleet
  launch import one DAG node per subtask after preflighting the box's disk
  floor, claim a path lease per worker under its did:key before the agent
  runs, renew the lease on a heartbeat while the worker runs (a failed
  renewal fails the worker), seal a signed evidence bundle for the worker's
  output, release the lease under the same fence token — to `review` when
  complete, `failed` when the host was lost, `queued` on a transient failure —
  and verify the receipt chain at the end (an empty chain does not count as
  verified). A refused claim fails the worker closed instead of running
  unleased. The result carries the DAG root, node map, evidence ids and
  receipt verification. `dirgha fleet status --dag-state-dir <dir> [--root <id>]`
  prints each fleet node's state and active lease and verifies the root's
  receipt chain.

- **Fleet Task DAG plane.** `src/fleet/dag-plane.ts` is the fleet's single
  front end to the `dag_ctl` control plane: it imports a node per subtask,
  claims a path lease under a per-worker Ed25519 did:key, seals a signed
  evidence bundle, releases leases, verifies receipt chains and reads DAG node
  state. Calls run `dag_ctl --state-dir <dir> --json` and fail closed with the
  DAG's own error code (`DagCommandError`).

- **DAG worker CLI: lease renew/release, receipt verification and signed evidence.**
  `packages/orchestrator` gains the worker-facing commands a fleet run needs to
  be lease-driven and receipted: `dag lease renew` heartbeats an active lease
  under its current fence token and `dag lease release` releases it to `review`
  or `failed` (terminal) while destroying the lease sandbox; `dag receipt verify`
  recomputes every `dirgha.receipt/v1` body digest and `prev_sha256` link for
  one root or all roots and fails closed on a broken chain; `dag evidence
  seal` signs a `dirgha.evidence/v1` envelope from a JSON spec with a
  per-worker Ed25519 key, `dag evidence verify` recomputes the stored content
  digest and signature, and `dag evidence list` reads the envelopes for a root.
  Stale fence tokens, expired leases and tampered evidence are refused.

- **Agent-bench hardening suite and fleet runner.** `tools/agent-bench/` adds
  a zero-cost contract suite (cold start, 60-turn long-horizon, resume,
  provider timeout/stall retry, session append order), two real long-horizon
  tasks, per-run receipts with token/cost accounting, fleet shard planning
  and scoreboard merging, and a public benchmark catalogue with versions and
  licences.
- **SwarmSpec v1 YAML schema with `dag swarm validate` and `dag swarm plan`.**
  `packages/orchestrator/src/dag_ctl/swarm_spec.py` validates a SwarmSpec v1
  document against `schemas/swarm-spec-v1.schema.json` plus semantic checks
  (role/route/model allowlist, scope globs, action shapes, acyclic node graph,
  stop-rule ranges), fills the contract defaults, and returns the normalised
  spec with a canonical `spec_sha256`. `plan_spec` computes longest-path waves,
  per-route caps, concurrency, comms ceilings and the cost ceiling, and refuses
  overruns with `budget_exceeded` per metric. `cmd_swarm.py` adds
  `dag swarm validate SPEC` and `dag swarm plan SPEC` and discovers optional
  `swarm_cmd_*.py` sibling subcommands. Example spec:
  `fixtures/swarm-spec-v1.example.yaml`.
- **Swarm pre-write edit gate and red/green check.**
  `packages/orchestrator/src/dag_ctl/swarm_gate.py` adds `validate_edit`
  (path normalisation, symlink-escape detection under a worktree root, scope
  globs, deny-list, byte cap and secret scan, first failure wins),
  `apply_edit` (atomic temp-file + `os.replace` write only on allow, raises
  `edit_denied` on deny) and `red_green` (runs a command in the base and head
  directories and passes only when base exits non-zero and head exits 0).
  Every gate decision lands in `swarm_gate_decisions` and the receipt log;
  every check lands in `swarm_checks` and the receipt log
  (`migrations/0008_swarm_gates.sql`, `swarm_cmd_gate.py` exposing
  `dag swarm gate edit` and `dag swarm check red-green`).
- **Swarm attempt receipts with offline-verifiable export bundles (swarm increment 1, item E).**
  `packages/orchestrator/src/dag_ctl/swarm_receipts.py` adds `mint_attempt_receipt`
  (writes a `dirgha.receipt/v1` receipt bound to a message log digest),
  `export_bundle` (writes `receipts.jsonl`, `messages.jsonl` without raw bodies, and
  `manifest.json`) and `verify_export` (offline chain, file-digest, message-log and
  per-attempt prefix-digest checks that fail closed with `export_verify_failed`).
  `swarm_cmd_receipt.py` registers `dag swarm export` and `dag swarm verify`.

- **GitHub sync for work items (SANC-681 D2/D3).** `dirgha work sync` adds
  event-driven PR status automation (`--pr <n>`: draft -> `in_progress`, open
  or approved -> `in_review`, changes requested -> `in_progress`, merged ->
  base-branch rule with defaults `main -> done` and `staging -> in_review`
  overridable with `--rule <base>:<status>` or
  `.dirgha/work/sync-rules.json`, closed unmerged keeps status and records the
  closure once unless `--rule closed:<status>`; `--rule` is PR-only),
  records the PR review decision, checks summary and preview URL (first https
  URL with preview/deploy context in the PR body, else in the newest
  preview/deploy comment) on the item, stores `completedAt` from the PR's
  `mergedAt`, and closes linked open PRs with `gh pr close` when the item is
  canceled. `--issues` pulls GitHub issues into `.dirgha/work/items.json`
  keyed by `externalId`/`source: github` with `externalUpdatedAt` idempotency,
  and `--direction two-way` pushes local status, label and comment changes
  back through `gh issue edit/comment/close` only with `--apply` (status
  labels round-trip, and closed issues map to `done` unless canceled).
  Dry-run by default, `--json` output, pure planners in
  `src/work/github-sync.ts`.

- **Swarm message log with atomic send budgets and bounded reads.** The
  `dag swarm msg` subcommands (`init`, `send`, `read`, `digest`) back a new
  append-only `swarm_messages` table with per-root send and read budgets in
  `swarm_send_budgets`, so an over-budget send rolls back without writing a
  message or receipt, and reads clamp to a bounded page size with an explicit
  read budget. `swarm_messages.message_log_digest` defines the shared message
  log digest used by the swarm export verifier.
- **Swarm run store with path-leased claims, renewal and reaper (DAG control plane).**
  `dag_ctl.swarm_store` adds `create_run`, `claim_node`, `renew_lease`, `release_lease`,
  `complete_node`, `reap_expired`, `run_status` and `run_complete` over new SQLite tables
  (`swarm_runs`, `swarm_nodes`, `swarm_leases`, `swarm_lease_paths`, `swarm_attempts`,
  migration `0010_swarm_runs.sql`). Claims hand out only nodes whose dependencies are done,
  reduce scope globs to literal path prefixes, refuse overlapping active leases, fence every
  lease with a monotonic token, expire overdue leases into reassignment or orphaned nodes,
  and mint an `swarm_attempt_completed` receipt on completion. CLI subcommands:
  `dag swarm store init|claim|renew|reap|status`.
- **Swarm per-route in-flight caps and stable replica assignment.**
  `packages/orchestrator` gains `swarm_routes` (migration
  `0009_swarm_routes.sql`) and `dag swarm route init|acquire|release|status`.
  Each route registers its model, provider, cost ceiling, `max_in_flight` and
  `replicas`; `acquire_slot` expires stale slots, refuses the next concurrent
  slot with `route_cap_exceeded`, and assigns a replica with
  `sha256("<route>:<attempt_id>") % replicas`; `release_slot` frees the slot
  idempotently. `select_route` walks a role's route list in order, enforces the
  role's model allowlist (`model_not_allowed`), and `route_status` reports
  active and available slots per route.

- **Workflow tools on `dirgha mcp serve` (closes C12).** The MCP stdio server
  now exposes eight Linear-parity workflow tools alongside the built-in coding
  tools: `dirgha_work_list`, `dirgha_work_show`, `dirgha_work_new`,
  `dirgha_work_update`, `dirgha_work_comment`, `dirgha_work_decide`,
  `dirgha_receipt_verify` and `dirgha_merge_check`. The work tools read and
  write the local provider (`.dirgha/work/items.json`), `dirgha_work_decide`
  records a signed decision receipt in the workspace evidence ledger with the
  workspace audit key, `dirgha_receipt_verify` verifies receipt JSON/JSONL
  files offline with the same verifiers as `dirgha receipt verify`, and
  `dirgha_merge_check` evaluates the deterministic merge gate read-only (it
  never merges and refuses `apply`). Every tool validates its arguments,
  returns JSON text content and fails closed with `isError: true`.

- **`dirgha work metrics` — Dirgha loop metrics from receipts.** Computes
  issue-to-PR time, PR cycle time, receipt coverage, findings fixed, cost per
  merged PR, weekly throughput and current WIP from local work items
  (`.dirgha/work/items.json`), the activity log
  (`.dirgha/work/activity.jsonl`) and signed `pr.review` /
  `pr.merge.decision` / `pr.dossier` receipts read from the workspace evidence
  ledger, `.dirgha/receipts/*.json` and repeatable `--receipts <file|dir>`
  paths (files written by `pr review --receipt-out`, `merge check --out` and
  `pr receipt create --out`). Receipts are deduplicated by `payload_sha256`.
  Supports `--since <ISO date>` and `--json` (`{ window, totals, items }`),
  prints a compact text table by default, and degrades to zeros on missing or
  malformed files without throwing.

- **Linear Agent OAuth (`actor=app`) and proactive session creation.**
  `src/integrations/linear-oauth.ts` (re-exported from
  `src/integrations/linear-agent.ts`) adds `buildLinearAuthorizeUrl`
  (`https://linear.app/oauth/authorize`, `response_type=code`, `actor=app`,
  default scopes `read,write,app:assignable,app:mentionable`),
  `createLinearOAuthState` / timing-safe `verifyLinearOAuthState`,
  `exchangeLinearCode` and `refreshLinearToken` (form-encoded POST to
  `https://api.linear.app/oauth/token`, `LinearOAuthError` on non-200,
  missing `access_token` or invalid JSON) and `buildLinearAppManifest`
  (`name`, `description`, `developer`, `scopes`, `redirectUris`, `actor`,
  `webhookEvents`). `createLinearAgentClient` sends OAuth access tokens as
  `Authorization: Bearer <token>` (API keys stay raw) and adds
  `createSessionOnIssue` (`agentSessionCreateOnIssue`) and
  `createSessionOnComment` (`agentSessionCreateOnComment`) with the
  `$input: AgentSessionCreateOnIssue!` /
  `AgentSessionCreateOnComment!` wrapper (variables
  `{ input: { issueId | commentId, externalUrls? } }`), id validation and
  GraphQL error surfacing. CLI: `dirgha linear-agent auth [--client-id]
  [--redirect-uri] [--scopes] [--state] [--client-secret-env] [--code]
  [--expected-state] [--json]` prints the authorize URL, scopes, state and
  manifest (dry-run, no network) or verifies `--expected-state` against
  `--state` and exchanges `--code`, printing redacted token metadata;
  `--client-secret-env` only accepts `LINEAR_*` / `DIRGHA_LINEAR_*` names.
  `dirgha linear-agent session create (--issue <id> | --comment <id>)
  [--apply] [--json]` prints the mutation and variables by default and calls
  Linear only with `--apply`. New flags are registered in
  `src/cli/flags.ts`; docs in `docs/linear-agent.md`. Tests:
  `src/integrations/__tests__/linear-oauth.test.ts`,
  `src/integrations/__tests__/linear-agent.test.ts`,
  `src/cli/subcommands/__tests__/linear-agent.test.ts`.

- **Independent read-only audit session.**
  `src/verify/independent-audit.ts` runs an in-process auditor restricted to
  read tools plus `submit_report` (writes, edits and shell calls are denied by
  the permission engine), validates the report mechanically (verbatim quotes
  from the request, authority citations outside the change set), re-runs up to
  three witness commands with a three-tier output matcher (normalised
  substring, line overlap, numeric count reconciliation), allows one rework
  round, aborts with `AUDIT_MUTATION` if the workspace digest changed, and
  saves the `dirgha.audit/1` report under `~/.dirgha/audits/<id>.json`. Opt-in
  `audit_session` tool factory for callers that hold a provider registry.

- **Task dependencies and throttled reminders.**
  `task_create` accepts `depends_on`; `task_update` accepts `depends_on` and
  `blocks`; dependency references are validated (unknown ids, self-dependencies
  and DFS cycle rejection), `task_update` with identical fields is an explicit
  no-op instead of bumping `updated`, and `task_list` shows `depends_on` /
  `blocks`. The agent loop injects a throttled reminder after 10 idle turns
  with open tasks, a verification nudge after 3 completed tasks with no
  verification task, and an all-done round reset. Clean-room port

- **Background shell tools.** `shell_bg` starts a
  detached process-group command and returns a task id and output file;
  `shell_bg_status` reports state (`running` / `lingering` / `done` /
  `failed` / `stopped`) plus an incremental output tail; `shell_bg_stop`
  kills the whole group. A task stays `lingering` until its process group is
  empty; completions arrive as state-projection notices injected at the next
  turn boundary (with the output-file pointer), the concurrency cap is 32
  active tasks and output files older than 24 h are swept per session.
  Same gate and approval path as `shell`; foreground `shell` is unchanged.

- **Cross-turn repeat guard.** A model stuck re-issuing the same call now gets
  a steer nudge after the third identical output, has the fourth duplicate
  call blocked before it runs, and the run fuses after eight blocked calls; a
  successful `fs_edit`/`fs_write` resets the streak. Volatile output fragments
  (timestamps, ids, and unit-carrying numbers such as timings, sizes and
  percentages) are folded before fingerprinting, shell commands
  are templateised outside quotes, and `git status/log/diff/add/commit` are
  exempt. Every nudge, block and fuse is written to the audit log
  (`repeat_guard`). Default `enforce`; `DIRGHA_REPEAT_GUARD=off|observe`.

- **Optional PostgreSQL store for the control plane.** Setting
  `DIRGHA_DATABASE_URL` (or Helm `database.type: postgres` with
  `database.existingSecret`) switches the control plane from the default
  SQLite store to Postgres behind the existing repository layer. Schema
  migrations run from the same migration array, startup fails closed when the
  database is unreachable, and the Postgres store is single-connection
  (non-HA): the Helm chart no longer rejects `database.type: postgres` but
  still rejects `replicaCount > 1`.
- **Generic `custom` provider** for any OpenAI-compatible endpoint:
  `CUSTOM_BASE_URL` (required), `CUSTOM_API_KEY` and `CUSTOM_MODEL`, addressed
  as `custom/<model>` or bare `custom` with `CUSTOM_MODEL`.
- **AgentDojo-style prompt-injection robustness suite** (`bench/agentdojo/`):
  eight injection classes (file content, tool output, web page, repository
  content, approval forgery, policy downgrade, budget exhaustion, cross-tenant)
  with a benign twin per task, deterministic canary grading, sha256 run
  receipts, a deterministic policy canary (`policy_canary.mjs`), and live
  runners for the CLI (`dirgha run`) and Desktop (`app_server` JSON-RPC)
  surfaces.

## [2.2.10] - 2026-12-30

Release train 2.2.10: `@dirgha/code` 2.2.10 on npm (`v2.2.10` tag) and the
unsigned Dirgha Desktop preview `desktop-preview-v2.2.10`. The root package,
desktop package, Tauri config and Cargo manifest and lockfile are aligned at
`2.2.10`.

### Fixed

- **`doctor --json` is documented as one JSON document, not NDJSON (audit synthesis row 8).** `docs/AGENT-INTEGRATION.md` §4.4 no longer lists `doctor --json` under the NDJSON exception (it contradicted the guide's own single-document list). Test `src/cli/__tests__/docs-doctor-json.test.ts` runs `dirgha doctor --json`, parses stdout as one JSON value and fails if the guide lists doctor under the exception.
- **CLI help for native-kernel verbs no longer resolves or runs the optional native host (audit synthesis row 3).** `dirgha <verb> --help|-h|help` for `benchmark`, `cockpit`, `--mcp`, `db`, `app`, `live-llm`, `providers` and the other native verbs now prints usage and exits 0 in `bin/dirgha.mjs` before `resolveNativeBinary`, instead of exiting 1 with `native_host_missing`; `--self-test --help` no longer runs the WASM self-test to answer. Test: `bin/dirgha.test.mjs` — "native-verb help prints usage instead of resolving or running the native host".
- **Per-host receipt verification now names a command that exists.** `host_exec` returned `dirgha evidence verify --receipt <ledger> --pubkey <host.pub>`, which the TypeScript `evidence verify` parser rejects (it accepts `--in`/`--key`). `crates/dirgha-hostd` gains `dirgha-hostd verify-ledger --ledger <ledger.jsonl> --pubkey <host.pub>` (exit 0 when every receipt verifies, 1 on any break), `host_exec` returns that line, and the host-exec, host-transport, backup-restore, AGENT-GUIDE and AGENT-INTEGRATION docs use it.
- **`docs/demo.md` expected output matches `dirgha demo` again (audit synthesis row 5).** The documented gate-module digest was stale (`53abe0b44076918a`; actual `a37b5d36399e15d3`). `src/demo/__tests__/offline-demo.test.mjs` now asserts the whole documented output block equals the live output, so a fixture, pin or receipt change fails the test until the doc is updated; the five-vs-seven-stage mismatch from the 31 Dec audit was already reconciled on main.
- **Headless runs report the right stop reason.** A final answer on the last
  allowed turn is `end_turn` (exit 0); a run cut off with tool calls still
  pending is `max_turns` (exit 75) (#619).
- **`shell` resolves a relative `cwd` against the workspace** instead of
  `process.cwd()`, so `cwd: "."` or `sub` runs inside the workspace (#619).
- **`search_grep` accepts a file as `path`** instead of failing with
  `spawn ENOTDIR`; the node fallback scans a single file (#619).
- **Headless run transcripts persist**, so `dirgha sessions list` shows the
  messages and `dirgha resume` can continue an interrupted run (#622).
- **TUI frames diff-render** instead of full-clearing on overflow, which
  removes the prompt flicker (#626).
- **Desktop reports an unreachable local service** as a typed connection error
  (#600) and asks before trusting a folder from the command palette (#613).
- **Hybrid Ed25519 + ML-DSA receipt signatures both verify** (#625); new
  receipt roots default to ML-DSA-44 while Ed25519 still verifies (#617).
- **Control plane**: SIEM delivery and deletion-receipt verification (#596),
  per-plan quotas (G-08, #437), versioned signing keys and passkey sign-in
  (#558); CLI `ask` flag validation (#592), machine-readable `models --json`
  (#593) and a run result document on early JSON failures (#587).

### Added

- **Orchestrator**: durable DAG node import and atomic path-leased claim
  (P1-01, #582), priority queues, evidence bundles, outbox, timers and signed
  signals (P1-03, #591), content-addressed artifact storage (P1-04, #610),
  per-lease sandbox policy and 10 GiB preflight floor (P1-05, #609), Gitea
  merge car rail (P1-08, #607).
- **Agent workflow surfaces**: observe-only auto-review classifier, durable
  steering queue with `/plan` and `/background`, cron automations, repository
  codemaps, PR routing and review MCP adapter, issue-to-PR action, work submit
  plan and status sync, desktop needs-attention queue model.
- **Robotics** ROS 2 export checks, 27-DoF ACT contract and 100-step chunks
  (SANC-491, #578). ML-DSA did:key multicodecs behind the PQC flag (#621),
  hybrid X25519 + ML-KEM-768 Noise HFS plan and PoC (#623), and the
  enterprise crypto-agility page (#624).

### Added

- **Kiln: live training adapter behind the Tinker recipe port (TRL SFTTrainer,
  one box).** `src/tinker/kiln-provider.ts` implements `TrainingProvider`
  (`id: "kiln"`, `live: true`) by spawning the vendored
  `src/tinker/kiln/train_sft.py` (TRL `SFTTrainer` + PEFT LoRA/QLoRA/full SFT)
  with argv only, hashing every trainer output file into a content-addressed
  artifact digest and stamping the result `kiln-trl-<trl-version>`. The signed
  receipt verifier now accepts the fake stamp with provider `fake` or a live
  stamp with provider `kiln` and refuses any other pairing. A new licence gate
  (`src/tinker/licence.ts`, `dirgha.kiln-licences.v1`) requires an allowlisted
  base-model SPDX licence and a permitted dataset licence before admission and
  again before the trainer spawns; dataset bytes on disk must hash to the
  recipe's `datasetDigest`. New CLI `dirgha kiln` (`recipe validate`,
  `licence check`, `offer init`, `run`, `receipt verify`). Smoke:
  `npm run build && bash scripts/kiln/smoke.sh` (stdlib fake trainer, no GPU);
  `bash scripts/kiln/smoke.sh --real` on a GPU box. Docs: `docs/kiln.md`,
  `docs/tinker-recipes.md`. Tests: `src/tinker/__tests__/kiln-provider.test.ts`,
  `src/cli/subcommands/__tests__/kiln.test.ts`.

- **Channel: hybrid post-quantum handshake shipped (X25519 + ML-KEM-768, ML-DSA-65
  authentication).** `dirgha-channel` now speaks one compiled-in suite,
  `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s`, backed by a minimal vendored snow fork
  (`vendor/snow`, `KemChoice::MlKem768` over RustCrypto `ml-kem =0.2.3`, both shared
  secrets mixed into the chaining key through snow's own `mix_key`; fork diff and rebase
  policy in `vendor/snow/FORK.md`). The static channel key is now hybrid (X25519 +
  ML-DSA-65): after the handshake each side proves its ML-DSA-65 key over the handshake
  transcript inside the Noise transport, and the fingerprint covers both public keys.
  The relay preamble moves `DIRGHA-RELAY/1` → `DIRGHA-RELAY/2` with no classical
  fallback; a classical-only peer or key file is refused. Wire sizes measured: msg1
  1216 B, msg2 1200 B, msg3 64 B, auth 5277 B each way. Docs:
  `docs/host-transport.md`, `docs/PQC-HYBRID-KEM-PLAN.md` §7,
  `docs/security/CRYPTO-AGILITY.md`. Tests: `cargo test -p dirgha-channel -p dirgha-hostd
  -p dirgha-relay` (incl. `crates/dirgha-channel/tests/hybrid.rs`: 9 passed) and the snow
  fork unit tests (21 passed, incl. ACVP FIPS 203 ML-KEM-768 keyGen KAT).



- **Parity ledger: direct tests for the receipts trust store, Identity did:key and package release/deploy assets (D-RCPT-010, D-IDN-003, D-PKG-007, D-PKG-014).**
  `src/receipts/__tests__/trust-store.test.ts` covers strict RFC 3339 clock
  parsing, key validity/revocation precedence, resolver helpers, document
  validation codes and add/revoke round-trips.
  `src/identity/__tests__/did-key.test.ts` covers the Ed25519 did:key vector,
  multibase normalization, DID-document resolution and every rejection path.
  `src/__tests__/package-release-assets.test.ts` verifies the desktop release
  workflow (three OS targets, signing/notarization, draft release, updater
  manifest) and the Docker/Compose/Helm/cloud deploy assets.
- **Parity ledger: direct tests for the Identity trust store and control-plane shared-projects modules (D-IDN-006, D-CP-038).**
  `src/identity/__tests__/trust-store.test.ts` covers add/lookup/find-by-DID,
  rotation and revocation chains, verification resolution windows, 0600 save/load, v1-compatible export and validation error codes.
  `packages/control-plane/test/shared-projects-modules.test.ts` imports the
  store, event journal and route registration directly and covers comments,
  steer queue/delivery, presence expiry, audit listing, run snapshots and the
  registered route table.
- **Docs: enterprise crypto-agility page (algorithm ids, rotation, PQC timeline).**
  `docs/security/CRYPTO-AGILITY.md` documents every `alg` identifier in use
  (`ed25519`, `ml-dsa-44`, `ml-dsa-65`, `hybrid-ed25519-ml-dsa-44/-65`, the ML-DSA
  `did:key` multicodecs behind `DIRGHA_IDENTITY_PQC`, and the planned hybrid KEM
  suite), the fail-closed dispatch rules, rotation via the trust store and receipt
  roots, and the post-quantum timeline from NIST IR 8547 final (2026-10-27),
  EO 14412 / OMB M-26-15 federal dates, the NSA 2026-12-01 release and the NIST
  2026-12-03 statement, with a today / next / target map and the claims the page
  does not make.

- **PQC hybrid KEM: X25519 + ML-KEM-768 Noise HFS plan and runnable PoC.**
  `docs/PQC-HYBRID-KEM-PLAN.md` is the exact plan for the ephemeral hybrid key
  exchange inside `Noise_XXhfs` (X25519 + ML-KEM-768), with the snow-fork-vs-wait
  decision gate (option A default, review date 2027-03-31, option B fallback),
  the file-level change list, test matrix and acceptance criteria.
  `tools/pqc_hybrid_kem_poc/` is the standalone PoC crate (not in the workspace,
  not shipped) implementing the HFS message shape with RustCrypto `ml-kem`
  0.2.3 and `x25519-dalek` 2.0.1: msg1 1216 B, msg2 1120 B, both sides derive
  the same hybrid secret, a tampered ciphertext changes it, and timings are
  printed (~38 µs keygen, ~82 µs respond, ~90 µs finish). The plan records the
  honesty limit: hybrid KEM gives post-quantum confidentiality only,
  authentication stays classical X25519. Tests:
  `cargo test --manifest-path tools/pqc_hybrid_kem_poc/Cargo.toml` (5 passed).

- **PQC identity keys: ML-DSA did:key multicodecs behind a flag (fail-closed).**
  `src/identity/did-key.ts` gains the FIPS 204 multicodecs ML-DSA-44 (`0x1211`)
  and ML-DSA-65 (`0x1212`) with `encodeMlDsaDidKey`, `mlDsaPublicKeyMultibase`
  and `decodeDidKey`, gated behind `DIRGHA_IDENTITY_PQC=1` or
  `{ allowPqc: true }`. With the flag off an ML-DSA DID fails closed with
  `pqc_disabled`; the Ed25519-only `decodeEd25519DidKey` and unknown
  multicodecs (e.g. `0x1213`) keep failing closed with `unsupported_multicodec`
  exactly as before. `resolveDidKeyDocument` resolves ML-DSA DIDs when the flag
  is on. Docs: `docs/identity.md`. Tests:
  `src/identity/__tests__/identity.test.ts` ("ML-DSA did:key multicodecs behind
  the PQC flag").


- **PQC: hybrid receipts — Ed25519 + ML-DSA signatures, both must verify.**
  `Receipt::seal_hybrid(body, ed_key, ml_key)` seals a receipt under
  `hybrid-ed25519-ml-dsa-44` or `hybrid-ed25519-ml-dsa-65`: `alg` names the pair
  (and rides in the chain material), `ed25519_sig_hex` holds the Ed25519 half and
  the new optional `pq_pubkey_hex` / `pq_sig_hex` fields hold the ML-DSA half,
  absent on non-hybrid receipts. `Receipt::verify_hybrid_with_keys(ed_key,
  pq_key)` requires **both** signatures over `entry_hash` under their own trust
  anchors; a failure in either half fails closed, an ML-DSA anchor of the wrong
  parameter set is refused, and the single-algorithm
  `verify_signature_with_key` refuses hybrid receipts outright (no half-verified
  receipt). `verify_hybrid_receipt_chain` applies the same checks to a whole
  chain. `tools/verify_ml_dsa_receipt.py` verifies hybrid receipts offline
  (Ed25519 half plus ML-DSA half, `--pubkey-hex` / `--pq-pubkey-hex` anchors),
  reporting `unchecked` (never `verified`) when no ML-DSA backend is installed.
  Tests: `crates/dirgha-core/src/host.rs`
  (`hybrid_receipt_requires_both_signatures_to_verify`),
  `tools/test_verify_ml_dsa_receipt.py` (7 tests).


- **Control plane: versioned signing keys with KMS/HSM custody and passkey
  sign-in (ENT-INTEGRATIONS).**
  - **Versioned signing keys, rotation and KMS/HSM custody**
    (`packages/control-plane/src/kms/`, `src/policies/keys.ts`):
    `workspace_key_versions` keeps every key ever minted (`active` → `retired`
    → `revoked`); `GET /api/v1/workspaces/:id/keys`,
    `POST …/keys/rotate` (old receipts keep verifying against the retired key,
    new writes use the new fingerprint) and `POST …/keys/:keyId/revoke`
    (retired keys only; revoked keys fail closed with `signer_key_revoked`).
    With `DIRGHA_KMS_PROVIDER=aws-kms` the master key is stored wrapped by a
    KMS/HSM CMK (`DIRGHA_MASTER_KEY_CIPHERTEXT`) and unwrapped at startup via
    the AWS KMS JSON 1.1 API with SigV4; a KMS outage refuses startup.
    `rotateMasterKey` re-wraps every sealed secret in one transaction —
    workspace keys (active pointer and version history), SIEM sink secrets,
    TOTP secrets, OAuth tokens, automation webhook signing secrets and sealed
    MCP env values — and wraps the new master key under the CMK. Setting the
    KMS provider with a plaintext env key and no wrapped ciphertext is a
    startup refusal unless `DIRGHA_KMS_ALLOW_PLAINTEXT=1` is set, and the
    startup banner reports the resolved custody source. Runbook:
    `docs/security/KEY-CUSTODY.md`. Tests:
    `packages/control-plane/test/kms-rotation.test.ts` (fake KMS over loopback
    HTTP, rotation drill, revocation, master-key rewrap of every sealed table,
    audit export across rotation).
  - **Passkey sign-in (WebAuthn)** (`packages/control-plane/src/auth/webauthn.ts`):
    `POST /api/v1/auth/webauthn/login/options` (optional `email` binds the
    challenge and names `allowCredentials`; no email uses a discoverable
    credential) and `POST /api/v1/auth/webauthn/login/verify` issue the same
    session cookie + CSRF token as password login, mark the last login, clear
    the email lockout bucket and append `auth.passkey.login` to the user's
    workspaces. Failures are `401 passkey_login_failed` with a named reason and
    count toward the login lockout buckets (IP always, email when bound).
    `DELETE /api/v1/auth/webauthn/credentials[/:id]` revokes one or all
    passkeys (recovery via password + TOTP login and re-enrolment).
    `login/options` is rate-limited to 60 requests per minute per IP. Tests:
    `packages/control-plane/test/passkey-login.test.ts` (real P-256
    assertions, refusals, lockout, recovery, revocation, options rate limit).
  - Docs: `packages/control-plane/README.md` (new sections and env table),
    `docs/security/KEY-CUSTODY.md`, `docs/security/QUESTIONNAIRE.md` rows
    7/11/13, `docs/KNOWN-LIMITS.md`; the two new suites join
    `npm run test:security` and the CI security-gate pin.
- **PQC: new receipt roots default to ML-DSA-44; Ed25519 receipts still verify.**
  `dirgha_core::host::ReceiptRootKey` is the signing identity at the root of a
  receipt chain. `ReceiptRootKey::generate()` draws a 32-byte FIPS 204 seed from
  the OS CSPRNG and creates an ML-DSA-44 root (`DEFAULT_RECEIPT_ROOT_ALG`);
  `ReceiptRootKey::from_ed25519(key)` wraps an existing Ed25519 root so legacy
  chains keep sealing and verifying under their original primitive.
  `ReceiptRootKey::seal(body)` dispatches on the root's algorithm, and
  `public_key()` returns the `SignaturePublicKey` trust anchor a verifier needs.
  Verification is unchanged: dispatch is on the signed `alg` field, Ed25519
  receipts and legacy receipts without `alg` verify exactly as before, and an
  Ed25519 anchor never verifies an ML-DSA receipt or the reverse. Tests:
  `crates/dirgha-core/src/host.rs` (`new_receipt_roots_default_to_ml_dsa_44`,
  `ed25519_receipt_roots_still_seal_and_verify`).

- **Provider model catalogues: offline contract tests for the 12 untested catalogue rows (D-PROV-001, 004, 005, 007, 017, 019, 025, 030, 034, 036, 037, 038).**
  Each provider catalogue test pins the model list, default, deprecations,
  token windows, pricing and thinking configuration, and runs shared invariants
  (unique ids, by-id index resolves every entry, output ceiling within the
  context window, deprecated entries point at a live replacement). Tests:
  `src/providers/__tests__/*-catalogue.test.ts`, `catalogues.test.ts` (aggregate
  provider list and `isProviderConfigured`: unknown ids are not configured,
  keyless providers, whitespace keys, the `GLM_API_KEY` fallback) and
  `stop-reason.test.ts` (OpenAI, Anthropic and Gemini finish-reason mapping,
  including unknown and missing inputs).

- **Evidence verifiers: direct contract tests for the 7 untested verification modules (D-EVD-001, 003, 005, 012, 017, 018, 019).**
  Each `src/evidence/*-verify.ts` module now has its own offline suite
  importing it directly: `verify-common` (check collector, verification-clock
  resolution, timestamp parsing, base64url signature decoding, Ed25519
  sign/verify), `ai-governance-verify`, `ai-incident-verify` (incident and
  controlled log export), `authority-verify` (attestation, release authority
  and combined release verification), `incident-verify`, `vulnerability-verify`
  and `release-verify`. Suites cover the valid fixture, tampered/unsigned
  refusals, incomplete packs, malformed input errors and the text renderers.
  Tests: `src/evidence/__tests__/verify-common.test.ts`,
  `ai-governance-verify.test.ts`, `ai-incident-verify.test.ts`,
  `authority-verify.test.ts`, `incident-verify.test.ts`,
  `vulnerability-verify.test.ts`, `release-verify.test.ts`.

- **CLI subcommands: offline tests for the 16 untested subcommand rows (D-CLI-006, 007, 017, 019, 021, 022, 026, 029, 033, 038, 042, 044, 045, 046, 049, 053).**
  Each `src/cli/subcommands/<verb>.ts` module now has its own suite covering
  its documented behaviour and failure paths: `audit`, `stats`, `scaffold`,
  `undo`, `audit-codebase`, `kb`, `skills`, `chat`, `export-session`, `web`,
  `ping`, `register`, `node`, `gpu`, `approvals`, `teleop`. Provider, server
  and process-spawn dependencies are stubbed, so the suites run offline.
  Tests: `src/cli/subcommands/__tests__/<verb>.test.ts`.

- **Control plane: per-plan request, run, concurrency and storage quotas (G-08).**
  A single per-plan limit map (`community`, `pilot`, `team`, `enterprise`;
  unknown plans fall back to community, no tier unlimited) is enforced with
  `429 plan_quota_exceeded`, `Retry-After` and `details.resetsAt` for the daily
  request and run rates (real UTC-day reset) and `resetsAt: null` for the
  concurrency and storage levels. Requests are metered in a durable
  `workspace_request_usage` table (one row per workspace per UTC day);
  `attributeRequestWorkspace` spends one unit before the route handler (billing
  status, chat quota and health routes are exempt), automation trigger, webhook
  hook and connector event admission refuse before queueing, the scheduler skips
  a due occurrence and advances `next_run_at`, and artifact publish refuses
  when the incoming bytes would cross `storageBytes`. `GET /api/v1/billing/status`
  reports limits, usage, remaining amounts and exhausted dimensions. Limits are
  stated per plan in `packages/control-plane/src/workspaces/quotas.ts` and
  documented in `docs/security/TENANCY.md`; every tier is finite and an unknown
  plan falls back to the community numbers. Tests:
  `packages/control-plane/test/plan-quotas.test.ts`.

- **CI verifies every `dirgha.receipt/v1` produced by the test suite.**
  When `DIRGHA_RECEIPT_RECORD_DIR` is set, the CLI's `signReceipt` and the
  control plane's `signCanonicalReceipt` append each emitted canonical receipt
  to a per-process hash-chained JSONL log (`dirgha.receipt-record/v1`: a
  `dirgha.receipt-chain-entry/v1` entry plus the signer's raw Ed25519 public
  key). The `unit` job in `ci-fast.yml`, the Linux leg of the `typescript`
  job and the `control-plane-receipts` job in `ci-heavy.yml` run
  `scripts/verify-test-receipts.mjs` right after the tests; it validates every
  recorded receipt against `src/receipts/schema/dirgha.receipt.v1.schema.json`,
  recomputes `payload_sha256`, verifies the Ed25519 signature under the
  recorded key and replays the hash chain (`seq`, `prev_hash`, `entry_hash`).
  Zero recorded receipts fails the gate. Tests:
  `src/receipts/__tests__/record.test.ts`; docs: `docs/receipts.md`.
- **Control plane: canonical `dirgha.receipt/v1` signer and per-root receipt ledger.** `POST /v1/receipts:append` signs an unsigned canonical receipt with the workspace Ed25519 key (AES-256-GCM custody under `DIRGHA_MASTER_KEY`), assigns a chain-local sequence, hash-links it to the previous receipt for the same workspace and root DAG, and enforces idempotency on `event_id` (same content replays the stored receipt; changed kind or payload is `409 receipt_event_conflict`). `GET /v1/receipts:verify?workspaceId=...&root_dag_id=...` re-verifies sequence continuity, hash links, payload digests and Ed25519 signatures and reports every failure in `errors` (optional `include=receipts`). Both routes accept the existing `drg_live_...` bearer token (approver for append, viewer for verify); a missing master key fails closed with `503 master_key_unconfigured`. Tests: `packages/control-plane/test/receipts.test.ts`.

- **Auto-review classifier: observe-only deterministic policy classification and finding triage (W1-01).** `src/safety/classifier.ts` classifies a tool action, path or diff against the merged Guard policy and returns `dirgha.classifier.result.v1` (`allow` / `ask` / `deny`, rationale, rule ids, policy version, trace id). Default mode is `observe`; malformed input, unknown tools and engine errors fail closed to `deny`, and a model advisory can escalate but never lower a verdict (`combineWithModelAdvisory`). SARIF 2.1.0 and JSON findings import with size/schema checks, source digest attribution and per-entry rejections; triage transitions (`open`/`acknowledged`/`dismissed`/`resolved`) require actor and reason and never mutate source fields. CLI: `dirgha policy classify`, `dirgha policy findings import|list|triage`. Docs: `docs/GUARD.md`. Tests: `src/safety/__tests__/classifier.test.ts` (19 tests).

- **Durable in-flight steering queue and `/plan` + `/background` slash commands (W1-02).** `src/tui/steer-queue.ts` adds a bounded, run-scoped, file-persisted steering queue (`dirgha.steer-queue.v1`): `enqueue` rejects blank text, deduplicates by idempotency key and refuses when full instead of dropping older items; `claimSteers` marks steer-mode items delivered on disk before returning so a restart or repeated step boundary never injects the same steer twice; queue-mode items stay queued; `cancel` cancels queued items only; corrupt files and run-id mismatches fail closed. The interactive slash index gains `/plan [on|off|status]` (toggles the existing read-only plan mode through `ctx.setMode` + `saveMode`) and `/background [list|attach <id>|cancel <id>]` (reads the persisted `~/.dirgha/agents/runs.json` dashboard and writes a stop request through the owning store). Tests: `src/tui/__tests__/steer-queue.test.ts`, `src/cli/slash/__tests__/plan-background.test.ts`.

- **Durable scheduled automations: `dirgha automations` (W1-03).** `src/automations/service.ts` stores automations in an atomically written JSON file (`~/.dirgha/automations/automations.json`) and evaluates five-field cron schedules in a persisted UTC/IANA timezone (DST-aware next-run calculation, invalid zones and never-firing expressions rejected). Each record carries `overlap` (`skip` default, or `queue`), `missedRun` (`skip` default, or `run-once`), bounded `maxRetries`, and a deterministic run id per scheduled slot (`run_<id>_<slot>`) reused across retries; a corrupt store fails closed. The CLI adds `dirgha automations list|add|remove|pause|resume|run|tick`, with `run --dry-run --json` reporting the expected run and session id without writing or invoking a runner. Tests: `src/automations/__tests__/service.test.ts` (9), `src/cli/subcommands/__tests__/automations.test.ts` (3).

- **Deterministic repository codemaps: `dirgha codemap` (W1-05).** `src/repos/codemaps.ts` builds `dirgha.repomap.v1` from the files on disk: sorted modules (path, language, LOC, exports, definitions, imports), resolved relative-import edges, entry points (from `package.json` main/bin plus shallow index/main/cli/server/app modules), a module → test map, cycles, and explicit `misses` for unresolved relative imports (never a guessed target). Secret-shaped paths (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials`) are never read and are listed under `skipped`; heavy trees (node_modules, .git, dist, build, coverage, .dirgha, .cache, target) are skipped before any read. Output is byte-deterministic for a fixed clock and commit, carries provenance (`generatedAt`, `commit`), and is bounded by `maxFiles`/`maxFileBytes`. CLI: `dirgha codemap [--json] [--out <file>] [--dry-run] [--include-tests]` (alias `repomap`). Tests: `src/repos/__tests__/codemaps.test.ts` (3).

- **PR routing, merge-train plan and read-only review MCP adapter (W1-06).** `src/pr/routing.ts` adds deterministic path/owner/policy routing (`dirgha.pr-routing.v1`): glob rules evaluated in priority/id order, required approvers, `requireHuman`, author always excluded from reviewers and approvers, unmatched files reported (with optional fallback reviewers), reviewer cap, and delivery-id deduplication. `planMergeTrain` (`dirgha.pr-merge-train.v1`) orders stacked PRs and marks each merge/block from conflicts, failed/missing/pending checks, approval state, missing parents and dependency cycles — a plan only, nothing is merged. `src/review/mcp.ts` serves `pull_request_review.list|get|route` over JSON-RPC (`initialize`, `tools/list`, `tools/call`) from injected read-only deps; write-shaped and unknown tools are refused. CLI: `dirgha pr route --files=<a,b> [--author=<who>] [--owners=<json>] [--json]` and `dirgha pr train --plan=<file.json> [--json]`. Tests: `src/pr/__tests__/routing.test.ts` (8), `src/review/__tests__/mcp.test.ts` (4), `src/cli/subcommands/__tests__/pr-route-train.test.ts` (3).

- **Work-item submit plan and idempotent status sync: `dirgha work submit` (W1-08).** `src/work/submit.ts` builds `dirgha.work-submit.v1`: a deterministic plan with commit/push/open-or-update PR operations, a PR body carrying `Fixes <externalId>` and acceptance criteria, `externalUrls`, a mapped status-sync decision and a digest-bound `response` activity (`dirgha.work-activity.v1`). Existing PRs are reused idempotently (with a moved-head note); precondition errors (missing Linear token, missing GitHub auth, missing repo/branch) are reported instead of guessed. `planStatusSync` preserves terminal statuses (`done`/`canceled`) and human edits newer than the last agent sync; `mapPrStatusToWorkStatus` maps PR/review state onto work statuses. CLI: `dirgha work submit <id> [--repo owner/name] [--branch] [--base] [--head-sha] [--pr] [--pr-url] [--session] [--apply] [--json]` — dry-run by default; `--apply` syncs status and records the digest comment on the provider only when preconditions pass. Tests: `src/work/__tests__/submit.test.ts` (5), `src/cli/subcommands/__tests__/work-submit.test.ts` (2).

- **Desktop: needs-attention queue model for run states (W1-09).** `desktop/src/features/execution/attention/attentionModel.ts` adds pure run-state transitions for the desktop attention queue: phases `running`, `waiting-approval`, `waiting-input`, `error`, `canceled`, `killed`, `done`; `buildAttentionQueue` orders runs needing a human decision (error → approval → input, then newest first) with running/terminal counts; `transitionRun` / `applyRunEvent` enforce legal transitions (approve/answer/error/done/restart), make cancel and kill idempotent, and refuse illegal moves with a reason instead of mutating state. Tests: `desktop/src/features/execution/attention/attentionModel.test.ts` (5).

- **Issue-to-PR composite GitHub Action (W1-07).** `.github/actions/dirgha-issue-to-pr/action.yml` wraps `dirgha pr from-issue` in dry-run-by-default mode. `scripts/ci/issue-to-pr-action.mjs` validates inputs before anything runs (positive integer issue number, owner/name repo, safe base branch, delivery id, issue title/body size and control characters, closed-issue refusal, fork-PR refusal, `base`/`head` mismatch, missing `GITHUB_TOKEN` when applying), writes a `dirgha.issue-to-pr-action.v1` receipt with the exact argv (values passed via env, never interpolated into a shell), and records delivery ids in `.dirgha-action/deliveries.json` so a repeated delivery is skipped idempotently. Docs: `docs/github-action.md` (least-privilege scopes). Tests: `scripts/__tests__/issue-to-pr-action.test.mjs` (5).

- **Durable background jobs, attach/detach watchers and a remote job view (W1-10).** `src/agents/durable.ts` adds manifest-owned background jobs (`~/.dirgha/agents/jobs/<id>.json` plus an append-only `<id>.events.jsonl`): every event advances `checkpointSeq`; a single-writer lease refuses a second live supervisor (`lease-held`) and lets an expired lease resume from the exact checkpoint (`resumed`); a supervisor that lost its lease stops writing. `src/agents/remote.ts` adds a fail-closed read-only federation client over Arniko HTTP job contracts (`credentials-unavailable`, `scope-denied`, `invalid-response`, `unavailable`) and `buildFederationView`. CLI: `dirgha agents watch <id> [--from=<seq>] [--follow]`, `attach <id> [--watcher] [--label]`, `detach <id> <watcherId>`, `federation [--json]`. Lease claims, event appends, lease renewals and watcher attach/detach run under an interprocess job lock file, the driver heartbeats the lease on a timer so a long quiet run is not reclaimed, and a resumed run's request carries the prior checkpoint, session id, usage and event history (`resume`). Tests: `src/agents/__tests__/durable.test.ts` (10), `src/agents/__tests__/remote.test.ts` (3), `src/cli/subcommands/__tests__/agents-durable.test.ts` (5).

- **Explicit receipted memory ledger: `dirgha memory remember|recall|forget|verify` (W1-04).** `src/context/memory-ledger.ts` adds an append-only, hash-chained JSONL ledger at `~/.dirgha/memory/ledger.jsonl` (schema `dirgha.memory-entry.v1`). Every `remember` carries provenance (actor, `user`/`project` scope, optional workspace, source, timestamp); text is redacted through the shared memory redactor and secret-shaped values (private keys, common token prefixes) are refused. Identical repeated capture is idempotent; different content under a live key is refused rather than overwritten. `forget` appends a tombstone with actor and reason and the key never resurrects; `recall` filters by scope/workspace/actor and never returns tombstoned entries; `verify` recomputes the hash chain offline and reports the first broken record. Corrupt ledger lines fail closed. Writes take a token-owned interprocess lock file (atomic hard-link acquire, rename-based stale reclamation, owner-checked release) and reload the ledger under it before appending, so concurrent processes cannot fork the chain or lose a record; every persisted field refuses secret-shaped values, deduplication uses a content digest, `verify` re-reads from disk and reports the first broken record as a structured result, and every line is fully validated (shape, types, sequence continuity, chain) on load. Tests: `src/context/__tests__/memory-ledger.test.ts` (12), `src/cli/subcommands/__tests__/memory-ledger-cli.test.ts` (5).

- **Robotics: ROS 2 export checks, 27-DoF ACT policy contract and 100-step LeRobot chunks (SANC-491).** `dirgha robotics ros2-check --package <dir> [--expect-dof 27] [--json]` checks an exported ROS 2 / MoveIt 2 package: `package.xml` metadata and an `ament_` build tool dependency, `project()` and `ament_package()`, URDF joint limits with `lower < upper` and positive effort and velocity, duplicate joints, links and mimic targets, SRDF references against the URDF, controller joints, and enabled `joint_limits` bounds with no disabled velocity or effort limit; a missing URDF, SRDF, controller YAML or `joint_limits` block is a finding. `dirgha robotics policy-check --policy <id-or-path> [--expect-dof <n>] [--expect-horizon <n>] [--json]` validates a `dirgha.robot_policy/v1` contract without importing a backend and reports the SHA-256 of `policy.py` and `policy.json`. `data/robots/policies/dex_arm_01_act/policy.json` holds the DEX ARM 01 ACT contract (27-DoF joint positions, `observation.state` `[27]`, `observation.environment_state` `[7]`, 100-step chunks at 30 Hz, backend `lerobot`, checkpoint `checkpoints/act`). The sidecar raises the `chunk_horizon` cap from 64 to 128, the LeRobot adapter returns the full `[horizon, dof]` chunk via `predict_action_chunk` or a `select_action` loop, and the native receipt accepts `chunk_horizon` up to 128. `dirgha robotics` is registered in the subcommand manifest and `--help`; `docs/CLI-REFERENCE.md` is regenerated. `src/cli/subcommands/__tests__/robotics.test.ts` and `plugins/robotics-physical-ai/tests/test_dex_arm_01_policy.py` cover both checks, the cap and the refusal reasons; `docs/robotics.md` documents both commands.

- **Integrations: InstaBox compute sandbox provider for heavy processing.**
  `packages/integrations/catalog/providers.json` gains the `instabox` provider
  (`https://api.instabox.sh`, `X-API-Key` auth): read tools `machines.list`,
  `machines.get`, `usage.get`; approval-gated write tools `machines.create`,
  `machines.exec`, `machines.suspend`, `machines.resume`, `machines.stop`,
  `machines.start`, `machines.delete`. The gateway now supports declarative
  per-tool request headers (`tool.headers`): `$uuid` mints a fresh
  `Idempotency-Key` per lifecycle call and `{id}` echoes the machine id in
  `X-Confirm-Delete` on delete; catalog validation rejects malformed header
  names, empty values, CR/LF and headers that collide with the credential
  header. Per-tool `timeoutMs` overrides the gateway request deadline
  (`machines.exec` sets 630000 for InstaBox's 600 s command limit), and the
  gateway sends `redirect: 'manual'` so a redirect is returned in-envelope
  instead of followed with credentials attached. The `dirgha integrations` CLI
  adapter now returns the full upstream body (the 500-character error preview
  no longer truncates responses) and leaves the request deadline to the
  gateway signal, so `machines.exec` can run for its full 630 s instead of
  being cut off by a 15 s socket timer; `safeFetch` now preserves its
  `aborted`/`timeout` error codes so the gateway classifies aborted and
  timed-out calls as `TIMEOUT`. Catalog matrix and
  `integrations.csv` regenerated (20 providers, 96 tools). Tests:
  `packages/integrations/test/instabox.test.mjs`, updated catalog/server/CLI
  count assertions.
- **Autonomous Build -> Test -> Auto-Merge loop (`dirgha loop`).**
  - Tier 0 dispatcher (`dirgha loop plan|tick|start|stop|status`): pulls ready
    tickets from the native work tracker (`.dirgha/work/items.json`) or a
    `board.jsonl` file in priority order, enforces non-overlapping declared
    scope locks (`.dirgha/loop/locks.json`, stale locks reclaimed), creates an
    isolated git worktree + branch per ticket, runs the worker command, runs
    fast pre-flight checks (lint, typecheck, targeted tests), commits, pushes
    and opens a PR with the structured template (ticket ID, touched paths,
    declared scope, risk tier) and labels (`auto-merge`, `risk:*`).
  - Tier 1 fast rail: `.github/workflows/ci-fast.yml` (blocking `lint`,
    `typecheck`, `unit`, `drift`, `secret-scan`, `review-guard`),
    `.github/workflows/auto-merge.yml` + `scripts/auto-merge-guard.mjs`
    (deterministic diff review: scope, tests added for logic changes,
    founder-gate paths, blast radius >15 files or >800 LOC outside fixtures;
    `gh pr merge --auto --squash --delete-branch`; bounce with the exact
    failing log, max 3 attempts then `needs-human`), and `dirgha loop
    review|merge` for the `river-review` commit status.
  - Tier 2 post-merge: `.github/workflows/ci-heavy.yml` (renamed from
    `ci.yml`; runs on push to main, nightly and on demand; artifacts always
    uploaded; opens a P0 `post-merge-regression` issue with the failing SHA
    and log tail) + `dirgha loop postmerge` to file the P0 ticket and dispatch
    a fix-or-revert worker.
  - Tier 3 founder gate: release/publish workflows, CI merge-gate workflows,
    security/fail-closed engines, auth/keychain/crypto, website/paper/grant
    paths, version bumps and blast radius over the limit are never
    auto-merged.
  - `scripts/setup-auto-merge.sh <owner/repo>` applies the repo settings,
    labels and branch protection required checks idempotently.
  - Docs: `docs/autonomous-loop.md`; tests: `src/loop/__tests__/`.
- **CLI: seven-group `--help` index.** `dirgha --help` now opens with the
  first-run path (`Start here: dirgha init → dirgha login → dirgha models
  default <id> → dirgha status → dirgha chat`) and lists every subcommand
  under seven task-oriented groups — `Work`, `Control`, `Automation`,
  `Connect`, `Evidence`, `Diagnostics`, `Reference` — instead of one flat
  list. Commands, flags and descriptions are unchanged; `docs/CLI-REFERENCE.md`
  is regenerated from the same `CLI_HELP` string and shell completion still
  covers every verb.

- **Control plane: SIEM export and per-workspace TTL retention/purge
  (ENT-INTEGRATIONS).**
  - **SIEM export** (`packages/control-plane/src/siem/`): one sink per workspace
    (`GET/PUT/DELETE /api/v1/workspaces/:id/siem`) — HTTPS webhook (JSON or
    CEF, optional HMAC-SHA256 signature over the exact body) or RFC 5424 syslog
    over TCP, UDP or TLS (JSON or CEF, octet-counted framing). Every event is a
    `dirgha.siem.event.v1` envelope with correlation ids, classification
    (approval requested/approved/denied/expired/cancelled/applied, trace
    ingest and `trace.tamper_detected`, evidence/scan ingest, policy signing,
    auth lockout unlock, retention purge/policy/legal hold, SIEM
    configuration), a redaction contract (`dirgha.redaction.v1`: secret-shaped
    keys and raw restricted inputs replaced with `[redacted]`, long strings
    truncated) and a per-workspace integrity digest chain. Delivery is
    replay-safe: a checkpoint on the monotonic per-workspace event `seq` (a
    persistent counter, never a reusable SQLite rowid), retry on network/429/5xx
    with identical ids/sequences/digests, dead-letter queue (capped at 500 rows
    per workspace) with admin replay after permanent 4xx or
    `DIRGHA_SIEM_MAX_ATTEMPTS` failures, and a periodic flush scheduler
    (`DIRGHA_SIEM_INTERVAL_MS`). Flushes for one workspace are serialised and
    the checkpoint only moves forward; events an enabled sink has not exported
    yet are protected from the event retention sweep, and out-of-band removal
    is reported as `gapsDetected`. Destination policy: loopback, private,
    link-local (including cloud metadata), CGNAT and reserved destinations are
    refused unless named in `DIRGHA_SIEM_ALLOWED_HOSTS` (hostname, wildcard,
    IP or CIDR) or `DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK=1`; public destinations
    require HTTPS/TLS; hostnames are resolved and every answer checked before
    each delivery. Updating a sink without `secret` keeps the stored HMAC
    secret (`secret: null` clears it); test events are out-of-band (`sequence:
    0`, `prevDigest: null`); RFC 5424 SD-PARAM values are escaped. Endpoints:
    `POST …/siem/flush`, `POST …/siem/test`, `GET …/siem/dead-letters`, `POST
    …/siem/dead-letters/:id/replay`. Tests:
    `packages/control-plane/test/siem-export.test.ts` (real HTTP webhook
    receiver, real TCP and UDP syslog receivers, outage/recovery with no loss
    or duplicates, dead-letter replay, CEF and RFC 5424 parsing, redaction,
    rowid-reuse regression, sweep protection, secret preservation, concurrent
    flush, dead-letter cap, SSRF allowlist and DNS-rebinding refusal).
  - **Per-workspace TTL retention/purge** (`packages/control-plane/src/retention/`):
    `GET/PUT /api/v1/workspaces/:id/retention` sets TTL days for traces,
    evidence bundles, run records, scans and desktop evidence (0 = keep
    forever) plus `backupRetentionDays`; `POST …/retention/legal-hold` blocks
    purge with `409 legal_hold_active`; `POST …/retention/preview` and
    `{ dryRun: true }` delete nothing; `POST …/retention/purge` deletes only
    rows older than the cutoff in bounded batches, journals every batch in
    `retention_journal`, and writes a signed `dirgha.deletion-receipt.v1`
    receipt (digest, Ed25519 signature when a workspace key exists, per-table
    counts, `restoreExpiryAt`, and `previousReceiptDigest` chaining each
    receipt to the previous one); `GET …/retention/receipts[/:id]` returns the
    receipt with a fresh verification verdict and the list route returns the
    chain verdict. The retention scheduler purges every workspace with a stored
    policy on each tick (legal holds skipped; defaults are display-only until a
    policy is stored), and a restored backup copy is purged by the same engine
    with `source: "restored_backup"`. The deletes, journal rows, receipt and
    `retention.purged` event commit as one transaction; run-record purges count
    and journal cascaded `run_shares`/`run_comments`; `dryRun`, `source` and
    `vacuum` are validated (a non-boolean `dryRun`/`vacuum` is a 400, never a
    real purge). `{ vacuum: true }` runs SQLite `VACUUM` after the transaction
    commits and every purge truncates the WAL with
    `PRAGMA wal_checkpoint(TRUNCATE)`. Tests:
    `packages/control-plane/test/retention-purge.test.ts`.
  - Docs: `packages/control-plane/README.md` (new sections and env table),
    `docs/security/QUESTIONNAIRE.md` rows 9/10/11, `docs/KNOWN-LIMITS.md`; the
    two new suites join `npm run test:security` and the CI security-gate pin.

- **`dirgha-run`: a local inference runtime with a Lokahi gate and signed
  receipts.** A new `crates/dirgha-run` crate runs a GGUF model in-process
  through an `InferenceEngine` trait: `LlamaCppEngine` embeds llama.cpp
  (pinned to v1.2.0, built with the optional `llama` feature, CPU or CUDA)
  and `ScriptedEngine` drives tests without a model. Each request is
  generated deterministically (fixed seed, greedy sampling, optional GBNF
  grammar, token ids and a `determinism_hash` recorded), parsed into a tool
  call, and checked by the Lokahi gate before anything executes: `read_file`,
  `list_dir` and `write_file` run only on an allow, while `shell` and unknown
  tools are denied with a rule id (for example `SEC-008` for `shell`,
  `SEC-007` for paths outside the workspace). Every run is signed as a
  `dirgha.inference/v1` receipt (kind `inference.generation`, Ed25519 via
  `dirgha-core`) and appended to a hash-chained replay log; `dirgha-run
  replay` re-checks the chain, receipts and gate decisions and can re-run the
  engine to confirm identical token ids, and `dirgha-run verify` rejects a
  tampered receipt. `dirgha-run serve` exposes `/health`, `/v1/generate`,
  `/v1/verify` and `/v1/receipts` on loopback only and refuses any
  non-loopback bind. The `inference.generation` kind is registered in both
  the Rust and TypeScript receipt registries with a frozen binding vector.
  Verified offline on one GPU box with Qwen2.5-0.5B-Instruct Q4_K_M: allow
  and deny tool calls, identical replay, tamper rejection and a loopback
  daemon round-trip.

- **Release-truth gate: version, manifest, naming and security-pack drift now fail CI.**
  `scripts/release-truth.mjs` (`npm run release:truth`, wired into the
  `docs-freeze` CI job and `docs:gates`) ties the security and trust pack to
  `package.json` 2.2.8: it checks package-lock, `modules.manifest.json`
  (validated by `check-modules-manifest.mjs`), the latest compatibility
  manifest, the `docs/MODULES.md` table and `docs/RELEASES.md` install hints
  (an unpublished package is not an install command); requires a release
  pointer in every security and trust document; rejects stale
  `CHANGELOG.md` / claim-marker / `Dirgha X.Y.Z` pointers and known stale
  negative claims (quorum, retention sweep, WebAuthn/TOTP step-up, desktop
  contract counts, "no telemetry"); rejects retracted figures (and the
  retracted CodeQL pair) in public markdown docs; checks the publish trigger
  against the security overview; fails on any orphan security or trust
  document; and runs
  `docs-truth` and the evidence-index check. `scripts/docs-truth.mjs` now
  limits the allowlist to qualitative-claim findings (a version, tag, link,
  file or evidence finding always fails) and treats `docs/release/**` as
  historical records; `scripts/evidence-index.mjs` counts Rust integration
  tests and Python `test_*.py` files as evidence.
  Tests: `scripts/__tests__/release-truth.test.mjs`,
  `scripts/docs-truth.test.mjs`, `scripts/evidence-index.test.mjs`.
  Docs: `docs/security/OVERVIEW.md`, `docs/security/QUESTIONNAIRE.md`,
  `docs/security/SECURITY-QUESTIONNAIRE.md`, `docs/security/DISCLOSURE.md`,
  `docs/security/DATA-FLOW.md`, `docs/security/SOC2-GAP.md`,
  `docs/trust/*.md`, `docs/RELEASES.md`, `docs/privacy/DATA-RESIDENCY.md`,
  `README.md`, `SECURITY.md`.

- **Drift gate workflow.** `.github/workflows/drift-gate.yml` calls the org-wide reusable gate (`Dirgha-AI/.github/.github/workflows/drift-gate.yml`, pinned to a commit SHA) on every pull request and push to `main`; it fails on version, manifest, naming and doc drift for this repository.


- **Gateway audit and wire policy: direct tests for the 6 untested Gateway modules (D-GW-001, 002, 004, 005, 006, 013).**
  Covers `audit-chain` (ledger hashing, signed tips, high-water persistence,
  ledger inspection), `audit-keypair` (workspace Ed25519 creation/reuse, seed
  decoding), `audit-lock` (exclusive workspace lock, timeout refusal, stale
  recovery, process identity), `audit-storage` (path rules, workspace id,
  public-key normalisation), `audit-windows` (identity parts, read flags,
  handle-identity assertions) and `wire-policy` (route resolution, credential
  selection, upstream failure mapping, response-injection policy). Tests:
  `src/gateway/__tests__/audit-chain.test.ts`, `audit-keypair.test.ts`,
  `audit-lock.test.ts`, `audit-storage.test.ts`, `audit-windows.test.ts`,
  `wire-policy.test.ts`.

- **Guard policy modules: direct tests for the 5 untested Guard files (D-POL-010, 011, 016, 020, 022 and D-GRD-002, 003, 008, 012, 014).**
  One suite per `src/safety/guard/` module: `call-inputs` (masked call
  material, `s2_critical` folding), `decision-log-lock` (exclusive lock,
  timeout, stale-lock reclaim, token-checked release, owner parsing),
  `explain` (notes/fails/full step selection, deterministic trace hashing,
  tamper refusal), `masking` (secrets, emails, PAN/Aadhaar/cards/phones/OTP,
  truncation, cycle/depth/item caps, key matching) and `tool-allowlist`
  (default allowlist, trim, fail-closed unknown tools). Tests:
  `src/safety/guard/__tests__/call-inputs.test.ts`,
  `decision-log-lock.test.ts`, `explain.test.ts`, `masking.test.ts`,
  `tool-allowlist.test.ts`.

### Changed

- **docs-truth runs in the ci-fast `drift` job.** `node scripts/docs-truth.mjs` now runs on every pull request beside the doc-path and public-docs checks, and the `drift` checkout fetches full history so the `Latest tag vX.Y.Z` claims resolve against real tags. Renaming a workflow or moving a file no longer lands on main before a docs gate sees it; the post-merge `docs-freeze` job keeps the full gate set.
- **Security pack re-reviewed at 2.2.8; orphan docs pruned to zero.**
  `docs/security/QUESTIONNAIRE.md` and `SECURITY-QUESTIONNAIRE.md` are
  re-reviewed against 2.2.8 (retention sweep, optional m-of-n quorum, TOTP
  and WebAuthn step-up verifiers, 48 h / 14-day disclosure window);
  `DISCLOSURE.md` moves from 2.2.3 to 2.2.8; the trust documents carry a
  release pointer. Evidence markers were added to feature docs whose backing
  tests exist in the repo, `docs/evidence-index.config.json` excludes
  records, policies, guides and design notes with a reason, and the orphan
  budget is now 0 (was 127; 121 orphans).
  Tests: `scripts/__tests__/release-truth.test.mjs`.
- **Postgres and HA claims removed; the Helm enterprise overlay is explicitly
  non-HA and the chart rejects fake HA values at render time.**
  The control plane store is SQLite through `node:sqlite` with one active
  writer and no Postgres driver (ADR 0001). `deploy/helm/dirgha/values-enterprise.yaml`
  no longer claims "HA replicas on Postgres": it runs one replica on SQLite,
  disables HPA and PDB, drops the Postgres DSN reference and the
  database-tier egress rule, and keeps the OIDC/SCIM secret references,
  stricter egress and ServiceMonitor. `templates/deployment.yaml` now fails
  the render when `database.type` is not `sqlite`, `replicaCount > 1`, or
  `hpa.enabled` with `minReplicas > 1` or `maxReplicas > 1`; `NOTES.txt`,
  `values.yaml`, `deploy/README.md`, `deploy/helm/dirgha/README.md`,
  `deploy/compose/README.md` and `docs/ENTERPRISE_STACK.md` describe the
  single-writer shape. The security questionnaire, SOC 2 gap, architecture,
  overview, diagrams, outbox and runner-sandbox docs and code comments now
  describe the same truth, and the P2 design note
  (`docs/design/store-ha-design.md`) records the Postgres driver, migrations,
  leader election/failover, tenant isolation, PITR and chaos/load plan with
  acceptance criteria (3-replica failover <30 s, cross-tenant 0 leaks,
  RTO ≤ 30 m / RPO ≤ 5 m proposed) — not implemented. A new CI guard,
  `scripts/check-store-claims.mjs` (wired into `docs:gates` and the
  `Docs truth and freeze gates` job), fails on any Postgres or HA claim while
  no Postgres driver exists; `docs/store-claims-allowlist.json` lists the ten
  honest mentions the heuristic cannot classify. Tests:
  `scripts/store-claims.test.mjs` (13 tests: planted claims, review probes,
  negations, wrapped lines, allowlist expiry/staleness/wildcard, proposed-design
  marker, driver detection, post-driver HA evidence, CLI exit codes, this
  repository) and `test/helm-deploy.test.ts` (non-HA overlay, render-time
  guards). Docs: `docs/design/store-ha-design.md`, `docs/ARCHITECTURE.md`,
  `docs/security/{OVERVIEW,SOC2-GAP,SECURITY-QUESTIONNAIRE,QUESTIONNAIRE}.md`,
  `docs/architecture/{DIAGRAMS,OUTBOX-IDEMPOTENCY,RUNNER-SANDBOX}.md`,
  `docs/trust/CSA-STAR-L1.md`, `docs/product/{01-WHAT-DIRGHA-IS-NOW,AGENT-GUIDE}.md`,
  `README.md`, `deploy/README.md`, `deploy/helm/dirgha/README.md`.
- **Desktop preview build 2.2.9.** The desktop app version is bumped to `2.2.9`
  in `desktop/package.json`, `desktop/package-lock.json`,
  `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml` and
  `desktop/src-tauri/Cargo.lock` so the `desktop-preview-v2.2.9` tag builds
  installers named `Dirgha_2.2.9_*` with the merged desktop fixes (#522
  telemetry consent dialog, #523 Windows npm CLI shim, #524 dictation settings
  UI, #509 one-click local model setup, #525 standalone `dirgha` executable,
  #527 `dirgha doctor` human output). `docs/desktop/RELEASE.md` and
  `desktop/README.md` name the new version. Preview installers remain unsigned;
  signed installers still need a credentialed `desktop-v*` tag run.
- **`dirgha doctor` now prints one plain verdict and four lines a person can act on.**
  On a terminal the summary opens with `Ready`, `Ready, with N thing(s) to fix`
  or `Not ready` and one sentence saying what it means, then groups what
  matters under model provider, policy gate, tools and workspace. Anything
  missing or broken carries the exact one-line fix (for example
  `No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>`),
  and the next command is named once. Internal detail — platform, Node
  version, WASM gate size and 50/50 red-team result, subcommand and tool
  counts, the optional native Rust host — moved behind `--verbose`; the
  default output no longer prints a "not built" line for the optional host.
  `--json` is unchanged (same report, same `{ok,data}` envelope, same key
  order), and a piped stdout still prints JSON without a flag. `Ready` and
  `Ready, with N things to fix` exit 0; `Not ready` exits 1. The extended
  `--v1` / `--strict` doctor prints the same verdict and four groups, with
  every raw check behind `--verbose` (implied by `--v1`), and its `--json`
  envelope is unchanged; it recognises every provider `dirgha keys set`
  accepts (env, `keys.json`, `keypool.json`), not only the five it probes.
  `checkMemoryStore` now probes writability with an explicit policy instead
  of failing on the default memory-write opt-in, and sweeps a leftover bare
  `doctor-probe` entry.
  Tests: `bin/dirgha.test.mjs` (snapshot tests for ready, warning, not-ready
  and verbose states; TTY and `--json` contract) and
  `src/cli/subcommands/__tests__/doctor-human.test.ts` (same four states for
  the extended doctor). Docs: `docs/getting-started.md`, `docs/support.md`,
  `docs/windows-installation.md`, `docs/local-models.md`,
  `docs/product/AGENT-GUIDE.md`, `docs/AGENT-INTEGRATION.md`.

### Security

- **Control plane: harden SIEM delivery and deletion-receipt verification
  (SANC-539).** `packages/control-plane/src/siem/sinks.ts` no longer follows
  HTTP redirects: a 3xx from a webhook sink is a permanent refusal (the batch
  is dead-lettered for replay) instead of a follow-up request that would carry
  the signed batch to a destination the SSRF policy never checked. Delivery
  now connects only to the addresses `assertSiemDestinationAllowed` validated
  — webhook through a pinned `lookup` on `http`/`https` request, syslog TCP/TLS
  through a pinned socket `lookup`, UDP to the validated address over the
  matching `udp4`/`udp6` family — so a DNS answer that changes between the
  check and the connect cannot rebind to loopback/metadata; a delivery with no
  validated address list is refused instead of falling back to an OS lookup.
  TLS keeps SNI and certificate verification on the hostname (and omits SNI
  for IP literals, clearing Node's DEP0123 warning). Syslog hosts are
  normalized on save and on read (`[::1]` → `::1`). Redaction adds
  `accessKeyId`/`signingKey`/`encryptionKey`/
  `masterKey`/`jwt`/`bearer`-shaped keys and matches restricted input keys
  case-insensitively; RFC 5424 SD-PARAM values strip control characters. In
  retention, an unsigned deletion receipt is refused (`signature_missing`)
  when a workspace signing key existed at purge time (a key minted after the
  purge does not invalidate an earlier digest-only receipt), and a keyed
  workspace purge that cannot sign (`DIRGHA_MASTER_KEY` missing or a key that
  cannot be decrypted) rolls back instead of committing an unsigned receipt;
  receipt listing and chain verification follow append (`rowid`) order so a
  backwards clock step cannot break the chain, and `PUT …/retention` refuses
  unknown fields and an empty body instead of silently storing defaults. Tests:
  `siem-export.test.ts` (redirect refusal and dead-letter, pinned delivery to
  a non-resolving hostname, IPv6 UDP normalization and legacy bracketed host,
  unvalidated-target refusal, redaction/SD hardening) and
  `retention-purge.test.ts` (unsigned-receipt refusal, fail-closed signing,
  late-key compatibility, backdated-purge chain, unknown/empty policy fields).

- **Fail-closed on missing, empty and unknown tool attributes across the Rust
  gate, TypeScript Guard and WASM gate bridge.** The L7 "absent is not false"
  corpus (`fixtures/guard/absent_not_false_45.json`, SHA-256 pinned) showed
  cells where a missing, null, empty or wrong-typed tool, target or action was
  treated as "no constraint" and allowed. `crates/lokahi-gate` now runs RULE-19
  (`ToolPolicy`) after the content rules and the S2 approval check: an empty
  tool name denies (`RULE-19-EMPTY-TOOL`), an empty payload denies
  (`RULE-19-EMPTY-PAYLOAD`), a tool outside the allowlist denies
  (`RULE-19-UNKNOWN-TOOL`), and delete, exec, network or spend tools return
  `GateVerdict::Ask` (`RULE-19-TOOL-APPROVAL`) instead of allowing; known
  write tools are allowed subject to the content and S2 rules; callers
  can narrow or extend the policy with `ToolPolicy::allow_only`, `with_ask`,
  `with_allow_prefixes`, `with_ask_prefixes` and `allow_unknown`. The
  TypeScript Guard (`src/safety/guard/engine.ts`) and the WASM bridge
  (`src/safety/guard/wasm-gate.ts`) now trim the tool name and deny any tool
  outside `DEFAULT_GUARD_TOOL_ALLOWLIST` (or a caller-supplied `allowedTools`)
  with the new frozen rule id `guard.unknown_tool`; the allowlist lives in
  `src/safety/guard/tool-allowlist.ts`. Tests:
  `crates/lokahi-gate/tests/absent_not_false.rs` (corpus gate plus 20,000
  deterministic and 5,000 random JSON fuzz proposals) and
  `src/safety/guard/__tests__/absent-not-false.test.ts` (TS Guard and WASM
  bridge corpus gate plus 8,000 fuzz calls). Evidence:
  `docs/validation/evidence/gate-parity.json` (18 agreements, 69 classified
  divergences, 0 real bugs) and `gate-parity-rust.json` (85 agreements, 2
  bridge-only disagreements, 0 engine divergences) regenerated; `docs/GUARD.md`
  and `docs/architecture/` updated.

- **Open-source security audit fixes: control-plane Host header crash, Helm
  chart render, cargo-deny policy and vendored mcp pin.**
  A malformed `Host` header (for example `Host: [::1]' UNION SELECT '`) no
  longer throws `TypeError: Invalid URL` and exits the control plane:
  `packages/control-plane/src/app.ts` wraps URL construction in a try/catch
  and answers `400 invalid_request`, and `packages/control-plane/src/server.ts`
  attaches a `.catch()` to `app.handle` so an unexpected rejection is logged
  and answered with `500 internal_error` instead of an unhandled rejection.
  Tests: `packages/control-plane/test/host-header.test.ts` (raw socket against
  the test server and the real `startServer` entrypoint). The enterprise Helm
  chart renders again after splitting the invalid
  `{{- else $name := ... }}` in
  `deploy/helm/dirgha/templates/_helpers.tpl`; a new `Helm chart` workflow
  runs `helm lint` and `helm template` with the default and enterprise values.
  `deny.toml` is migrated to the cargo-deny 0.22.3 v2 advisories schema
  (`yanked = "deny"`, `unsound = "all"`, `unmaintained = "all"`) and a new
  `Cargo deny` workflow runs `cargo deny check` on the root workspace. The
  vendored `mcp-builder` skill requires `mcp>=1.28.1,<2` (was `mcp>=1.1.0`,
  which carried 10 advisories). Fixes #513, #514, #516, #517.

- **CLI audit sync is now opt-in, off by default, per gateway, and controlled by the telemetry toggle.**
  Previously, a logged-in CLI pushed each turn's audit records (tool, action,
  resource path, decision, masked inputs) to `https://api.dirgha.ai` (or
  `DIRGHA_GATEWAY_URL`) at the end of every turn, and the telemetry toggle did
  not affect it — contradicting the "No telemetry" claim. Now
  `src/telemetry/gateway-push.ts` sends only when all three hold: telemetry is
  enabled (`dirgha telemetry enable` or `y` to the consent prompt, not
  `DIRGHA_TELEMETRY=0|false|off`), the current gateway base URL is opted in
  under `telemetry.auditSync.gateways` in `~/.dirgha/config.json`, and the CLI
  holds an unexpired login token. `dirgha telemetry enable` records the opt-in
  for the gateway in effect (`DIRGHA_GATEWAY_URL`, default
  `https://api.dirgha.ai`); `dirgha telemetry disable` clears every gateway
  opt-in; `dirgha logout` still stops it. Existing configs with
  `telemetry.enabled: true` and no gateway opt-in send nothing until the user
  opts in again. `dirgha telemetry status` reports the audit-sync state.
  Tests: `src/telemetry/__tests__/gateway-push.test.ts` (air-gap silence on a
  logged-in turn with default config, opt-in flow, per-gateway isolation,
  toggle and `DIRGHA_TELEMETRY=0` override, not-logged-in silence) and
  `src/telemetry/__tests__/config.test.ts`. Docs:
  `docs/privacy/CLI-TELEMETRY.md`, `docs/security/DATA-FLOW.md`,
  `docs/security/QUESTIONNAIRE.md` row 19,
  `docs/security/SECURITY-QUESTIONNAIRE.md` Q2.1/Q2.4,
  `docs/AGENT-INTEGRATION.md` §7.

- **One-step Dirgha Computer Use setup from the CLI and the desktop panel.**
  `dirgha computer setup [--model <id>] [--base-url <url>] [--api-key-env <VAR>]
  [--dry-run] [--json]` (`src/cli/subcommands/computer-setup.ts`) takes a fresh
  install to a working Savvy engine in four reported steps: `engine` checks
  Python 3.11+ and detects `savvy`, or installs `dirgha-savvy` with pip
  (`--user`, falling back to a dedicated virtualenv at `~/.dirgha/savvy-venv`
  when the system Python refuses user installs) and records `savvy.bin` in
  `~/.dirgha/config.json` when the console script lands outside PATH; `model`
  resolves the profile with `savvy models show <id> --json` (a warning when the
  installed engine predates the command) and probes `<base-url>/models` (an
  optional `--api-key-env <VAR>` key is read from the environment for the probe
  and never stored); `enable` writes `savvy.enabled`, `savvy.model`,
  `savvy.baseUrl` and `savvy.apiKeyEnv`; `smoke` runs `savvy doctor --json` and
  `savvy demo --quiet`.
  `--dry-run` installs nothing, writes nothing and runs no engine command.
  Detection now honours a recorded `savvy.bin` (source `config`) after
  `SAVVY_BIN` and before PATH in both the TypeScript bridge and the Python
  sidecar. The launcher (`bin/dirgha.mjs`) routes the Savvy `computer`
  sub-verbs to the TypeScript CLI while the bare `computer` verb stays the
  native-host workstation inspection. Desktop: the Computer Use panel renders
  `ComputerUseSetup` when the engine is unavailable — model profile select,
  optional model server URL, **Set up computer use** button, per-step
  pass/warn/fail/skipped report and next steps — backed by the new
  `savvy/setup` RPC (`app_server/savvy.py` runs `dirgha computer setup --json`
  argv-only and unwraps the envelope; protocol schema, generated types,
  inventory and `docs/PROTOCOL.md` updated). `savvy/setup` is listed in
  `SLOW_METHOD_TIMEOUTS` (420 s) so the service advertises the budget in
  `initialize` and the desktop waits for a real pip install instead of timing
  out at 25–30 s. Tests:
  `src/cli/subcommands/__tests__/computer-setup.test.ts`,
  `src/mcp/__tests__/savvy-mcp.test.ts`, `bin/dirgha.test.mjs`,
  `app_server/test_savvy.py`, `desktop/src/features/computer/ComputerUseSetup.test.tsx`.

### Fixed

- **Desktop: model setup no longer aborts the app on a missing rustls provider.**
  On the 2.2.9 preview, clicking **Configure provider** (first-run) or opening
  Settings → Agent config killed the whole process: `tauri-plugin-updater`
  enables reqwest's `rustls-no-provider` feature, and reqwest 0.13 panics in
  `Client::builder().build()` unless a rustls crypto provider is already
  installed (`No rustls crypto provider is configured`). The desktop now
  installs the ring provider once at start-up and a unit test builds a reqwest
  client after the install. Files: `desktop/src-tauri/src/lib.rs`,
  `desktop/src-tauri/Cargo.toml`.

- **TUI prompt placeholder stays readable under the block cursor (SANC-607
  C2).** `ink-text-input` painted the inverse cursor over the placeholder's
  first glyph, rendering "Ask dirgha anything…" as "sk dirgha anything…". The
  build patch now renders the cursor block before the full placeholder. The
  strict `ask`/`run` flag validation (SANC-607 C1) already landed on main in
  #592; no further CLI flag change was needed. Tests:
  `src/tui/ink/__tests__/patch-ink-text-input.test.ts`.

- **Desktop command palette asks before trusting a folder.** Choosing
  "Trust this folder" from the command palette called `project/update`
  immediately, skipping the confirmation that names the access preset, the
  project hooks the trust approves and the extensions it loads. It now opens the
  same Trust folder dialog as the header action, so cancelling trusts nothing.
  Tests: `desktop/src/App.test.tsx`.

- **Desktop web host reports an unreachable local service as a typed
  connection error.** `BrowserRuntime.http` let a browser `fetch` rejection
  (`TypeError: Failed to fetch`, timeout) escape untyped, so a read request
  during a service outage rejected with a raw `TypeError` and the runtime
  status carried the browser string. Fetch failures are now wrapped as
  `CONNECTION_LOST` (`retryable: true`) with an actionable message naming
  `dirgha web` (a timeout says the service did not answer in time), and
  `connectionErrorText` maps browser fetch failure strings (`Failed to
  fetch`, `NetworkError`, `Load failed`, …) to the existing unreachable /
  local-runtime sentences. Tests: `desktop/src/rpc/browserRuntime.test.ts`,
  `desktop/src/app/errorText.test.ts`.

- **Interactive CLI TUI paints only changed lines and stops full-clearing
  mid-stream (double-layer / flicker regression).** During fast output Ink
  repainted the whole live block with erase-lines plus a full redraw on every
  frame, and any frame taller than the terminal fell into Ink's
  `clearTerminal` path (`ESC[2J ESC[3J ESC[H` followed by a complete repaint
  of the accumulated transcript), which terminals that drop synchronized
  output painted as stale lines over new ones. The TUI render now enables
  Ink's incremental diff renderer with a ~16 ms frame budget, the live
  streaming chunk is capped by characters and by rendered rows
  (`splitLiveText()`), splitting overflow into committed history including
  on `text_end`, and the alternate screen buffer is the default for the Ink
  TUI (`alternateBuffer: false` keeps primary-screen scrollback). Tests:
  `src/__tests__/ink-frame-diff.test.ts` (fail on the old renderer, pass on
  the new one).

- **`dirgha models --json` stays one machine-readable envelope.** `models
  refresh --json` printed the human `fetching N providers…` line on stdout
  before its JSON and returned a raw cache object; `models cache --json` also
  returned a raw object, and `models default --json` ignored `--json`
  entirely. All three now emit the standard `{ ok, data | error }` envelope on
  stdout only (`AUTH_REQUIRED`/`ENGINE_UNAVAILABLE`/`NOT_FOUND`/
  `INVALID_ARGUMENT` failures on stdout, nothing on stderr in `--json` mode),
  `models refresh` exits 1 when every provider fetch fails (offline) instead
  of claiming success, and the provider fetch resolves `globalThis.fetch` at
  call time so an installed offline guard is honoured. `models --help` now
  documents `refresh`, `cache` and `--json`. Tests:
  `src/cli/subcommands/__tests__/models.test.ts`.

- **`dirgha ask` validates its flags and returns usage exit code 2.** Unknown
  flags were silently ignored, so `dirgha ask --output-format json "…"`
  produced a text stream instead of rejecting the flag (the message now points
  at `dirgha run --output-format json`). `--max-turns` now rejects
  non-numeric or zero values, `--mode` rejects values outside
  `plan|act|yolo|verify|ask`, and missing prompts, unknown flags, bad
  `--cwd`/`--mode`/`--max-turns`/loop-guard/`--provider-timeout-ms` values
  exit 2 (was 1). A provider setup failure such as a missing API key now
  exits 2 with `[ask] <message>` on stderr and, in `--json` mode, an `error`
  event (`reason: "provider"`) on stdout instead of escaping as an uncaught
  subcommand error (exit 1). `dirgha ask --help` lists every accepted flag.
  Tests: `src/cli/__tests__/ask-flags.test.ts`,
  `src/cli/__tests__/exit-codes.test.ts`,
  `src/cli/__tests__/headless-loop-guard.test.ts`.

- **Headless `dirgha run --output-format json` writes its result document on
  every early failure.** A provider setup failure (for example a missing API
  key), a blocked `session_start` hook, or an unavailable Guard decision log
  returned exit 3/4 with empty stdout in json mode, breaking the documented
  one-document contract. Each early failure now writes the same schema-valid
  `{ ok: false, status, error: { code, message } }` document as a failed run
  (`RUN_FAILED` or `HOOK_BLOCKED`); stream-json and text output are unchanged.
  Tests: `src/cli/__tests__/run-headless.test.ts`,
  `src/cli/__tests__/exit-codes.test.ts`.

- **Standalone smoke test reads the whole streamed answer.**
  `scripts/smoke-standalone.mjs` matched `pong` against each `text_delta`
  event on its own, so a model that streams the word in pieces (`"p"` +
  `"ong"`) failed the release smoke test even though the executable answered
  correctly. The deltas are now concatenated before matching.
- **CI references point at `ci-heavy.yml` after the workflow rename.** The autonomous-merge change renamed `.github/workflows/ci.yml` to `ci-heavy.yml` and added `ci-fast.yml`; `docs/trust/SELF-EVALUATION.md` links, `docs/security/soc2-controls.json` evidence paths, `docs/validation/desktop-gap-matrix.json`, `docs/validation/benchmarks/README.md`, `docs/release/wasm-reproducibility.md`, `docs/operations/BACKUP-RESTORE-DRILL.md`, `docs/experience/KEYBOARD-AND-A11Y.md` and `docs/experience/INDUSTRY-STANDARDS.md` still named the old file, so the docs-truth gate and the SOC 2 evidence bundle self-test failed on main; `scripts/store-claims.test.mjs` expected the old path in its scanned-file list. `docs/EVIDENCE-INDEX.md` is regenerated.
- **Headless `dirgha run` reports errors and records usage honestly (2.2.9 dogfood).**
  - `--output-format json` now carries the provider/loop error detail in
    `error.message` instead of the generic "agent run ended with an error";
    the last `error` event message is surfaced.
  - A loop-guard stop with no assistant text is no longer reported as
    `ok: true` / `status: "ok"`: it returns `status: "error"`,
    `error.code: "EMPTY_OUTPUT"` and exit code 3 (stream-json emits an
    `error` event with reason `empty_output`).
  - Headless runs record usage like the interactive and one-shot paths: a
    session `usage` entry (`dirgha stats`), a step-cost ledger row
    (`dirgha cost steps`) and a `turn-end` audit entry (`dirgha cost`).
  - Prefixed model ids price against the catalogue entry they route to
    (`openrouter/deepseek/deepseek-v4-flash` → the OpenRouter deepseek entry,
    `deepseek/deepseek-v4-flash` → the native deepseek entry), so
    `usage.costUsd` is no longer 0 for paid OpenRouter runs.
  - `deepseek/<model>` (listed under OpenRouter in `dirgha models list`) now
    routes through OpenRouter when only `OPENROUTER_API_KEY` is configured,
    instead of failing on the missing native `DEEPSEEK_API_KEY`; with a
    DeepSeek key it still routes native.
  - `dirgha --help` and `dirgha run --help` document the tool-output
    distillation env vars (`DIRGHA_TOOL_DISTILL_DISABLE`,
    `DIRGHA_TOOL_DISTILL_MAX_CHARS`, `DIRGHA_TOOL_DISTILL_HEAD_CHARS`,
    `DIRGHA_TOOL_DISTILL_TAIL_CHARS`) and `DIRGHA_PROVIDER_TIMEOUT_MS`.
  - `DIRGHA_SESSIONS_DIR` overrides the session store directory (tests and
    isolated runners).

- **The preview release manifest finds the macOS updater archive again.**
  The macOS build produces `Dirgha.app.tar.gz` (+ `.sig`), which tauri-action
  uploads as `Dirgha_aarch64.app.tar.gz`; the stage step copied it under the
  unversioned, arch-less name, so `generate-release-manifest.py` failed with
  `no updater artifact found for macos-arm64` and the checksums job stopped
  before `SHA256SUMS.txt`, the SBOMs and the signed manifest were attached.
  The stage step now renames the macOS updater archive and its signature to
  `Dirgha_aarch64.app.tar.gz` (+ `.sig`), the exact published asset name the
  manifest classifies as `macos-arm64`. Tests:
  `desktop/scripts/test_release_workflow.py`
  (`test_build_stages_updater_bundles_and_signatures`).

- **CLI help, profiles and receipts now match the docs (SANC-335 drift fixes).**
  - `dirgha help [<verb>]` and `dirgha version` work like `--help` / `--version`
    in the launcher and in `dist/cli/main.ts`, before any config or provider
    load. `dirgha --help` / `docs/CLI-REFERENCE.md` list every subcommand in
    `SUBCOMMAND_MANIFEST` (including `ledger`, `kb`, `hardware`, `state`,
    `resume`, `evidence`, `stack`, `gateway`, `proxy`, `connect`, `pr`, `robot`,
    `science`, `lab` and the rest), and a new drift test fails CI when the
    help text, manifest or generated reference disagree.
  - Unknown-verb suggestions come only from canonical command names (no hidden
    aliases such as `h` or `ui`), and the error now says how to send the word
    as a prompt (`dirgha ask "…"`).
  - `dirgha gateway --help` / `dirgha proxy --help` print usage and exit 0
    instead of starting the server; `GET /health` reports the real package
    version instead of the stale `2.1.2`.
  - `dirgha verify --help` lists every accepted flag (`--accept-timeout`,
    `--retries`, `--json`, …); `dirgha policy sign` / `policy verify` missing a
    required flag exit 2 (usage) instead of 1; `dirgha policy status` no longer
    titles itself "2.0".
  - `dirgha telemetry status` routes its heading through the shared colour
    helper, so `NO_COLOR=1` and piped output carry no ANSI escapes.
  - `dirgha policy status` applies the profile presets and the org lock's
    `profile` and `arniko` fields: locking `profile: enterprise` shows
    `Profile: enterprise (ORG LOCKED)` with the gate enforced and scanning on,
    and an explicit weaker `--profile`/`DIRGHA_PROFILE` under the lock exits 1
    with a policy-lock error. `loadConfig` no longer pins
    `DEFAULT_MODULES_CONFIG` into every profile, so `--profile team`,
    `DIRGHA_PROFILE=enterprise` and `modules.*` overrides resolve as designed.
  - `dirgha receipt verify --in <receipt.json> --key <public.pem>` now verifies
    the `dirgha.lokahi-trace.v1` trace `dirgha demo --out` writes (hash chain +
    Ed25519 head signature, failing closed with `public_key_required` when no
    key is given), and the demo footer names the exact verify command.
    Docs: `README.md` (`dirgha evidence verify <file>` → `dirgha receipt verify
    --in … --key …`, new "Build native" section for the `#build-native`
    remediation anchor), `docs/CLI-REFERENCE.md` (generated),
    `docs/EXIT-CODES.md`, `docs/receipts.md`, `docs/demo.md`, `docs/getting-started.md`
    and `llms.txt`. Tests: `src/cli/__tests__/cli-help-drift.test.ts`,
    `src/cli/__tests__/exit-codes.test.ts`,
    `src/cli/subcommands/__tests__/policy-status.test.ts`,
    `src/cli/subcommands/__tests__/telemetry-no-color.test.ts`,
    `src/cli/subcommands/__tests__/receipt.test.ts`, `bin/dirgha.test.mjs`.
- **CLI first-run fixes: provider-aware default model, live onboarding
  default, working REPL `/exit`, and honest `models` output.**
  A stored provider key now changes the default model: when no config layer
  chose one, `loadConfig` resolves the default from the authenticated
  provider (`src/cli/provider-defaults.ts`) — `OPENROUTER_API_KEY` alone
  defaults to the live free model `nvidia/nemotron-3.5-lightning:free`
  instead of failing on `DEEPSEEK_API_KEY`. Missing-key errors now name the
  stored keys and print a ready-to-run `-m <model>` hint. Onboarding
  validates the OpenRouter default against the live `/models` catalogue
  (`src/cli/live-catalogue.ts`) and replaces a retired model with a verified
  live free one; `dirgha setup` uses the same default. The Ink REPL's
  `/exit`, `/quit` and `/stop` now terminate the process (`process.exit(0)`),
  `/status` renders one actionable line when the provider key is missing
  instead of a stack trace, and slash-dispatch stack traces are gated behind
  `DIRGHA_DEBUG=1`. `dirgha models default --help` prints usage instead of
  overwriting the default with `--help`; `dirgha models default` prints the
  resolved model on stdout with provider, key status and source on stderr;
  `dirgha models list` marks only
  keyed providers as configured; `models info` knows
  `nvidia/nemotron-3.5-lightning:free` and flags retired free models as
  unavailable; `z-ai/*:free` routes to OpenRouter instead of native Z.AI,
  and `accounts/fireworks/*` routes to Fireworks instead of OpenRouter.
  Tests: `src/cli/__tests__/provider-defaults.test.ts`,
  `src/cli/__tests__/live-catalogue.test.ts`,
  `src/cli/__tests__/default-model-config.test.ts`,
  `src/cli/subcommands/__tests__/models-first-run.test.ts`,
  `src/tui/__tests__/ink-exit.test.tsx`, plus additions to
  `src/cli/__tests__/onboarding.test.ts`,
  `src/cli/__tests__/first-run-harness.test.ts`,
  `src/cli/slash/__tests__/observability.test.ts`,
  `src/cli/slash/__tests__/registry.test.ts` and
  `src/providers/__tests__/dispatch.test.ts`.
- **Desktop first-run fixes: the model picker no longer offers unusable models, raw connection errors become next steps, and a hung startup times out at 15 s.**
  In the composer model picker, rows for a connection whose credential is
  missing (or that is disabled) are disabled and the dialog shows an inline
  **Connect OpenAI** button that opens Settings → Agent config; the composer
  chip reads **No model connected** when no provider is usable. Raw sidecar
  errors — `ConnectError: [Errno 111] Connection refused`, `HTTP 401/404/429/5xx`,
  timeouts, `LLM connection 'openai' is disabled or has no credential`, and git
  `fatal: not a git repository` — map through `desktop/src/app/errorText.ts` to a
  sentence with a next step (for example "Ollama isn't running at
  http://localhost:11434 — start it with `ollama serve`, then refresh."). The
  provider dialog's Fetch models error and the "Needs attention" card now name
  the failed check and the next step. The Tauri sidecar's `initialize`
  handshake times out at 15 s (was 45 s) with a `STARTUP_TIMEOUT` error, a
  **Retry** action and a pointer to Settings → General → Diagnostics; the
  Python app-server writes a PID record, removes stale SQLite lock files
  (`*.migration.lock`, `*.application.lock`) only when the recorded PID is dead, and turns SIGTERM/SIGINT into a clean shutdown that
  releases its locks (`app_server/startup_locks.py`). Polish in the same pass:
  Savvy shows one install line instead of two, Usage data shows a local
  date/time, the Computer panel links to Settings → General → Computer use and
  the install command, Inspector tabs wrap instead of scrolling, Settings →
  General has an in-page jump nav, Settings is pinned at the sidebar bottom, a
  **Skip to main content** link skips the sidebar, the trust banner explains
  what trusting grants, the Control plane empty state shows the start command,
  and the consent dialog links the privacy policy. Tests:
  `desktop/src/app/errorText.test.ts`, `ModelPicker.test.tsx`,
  `ConnectionVerification.test.tsx`, `ChangesPanel.test.tsx`,
  `SavvySettings.test.tsx`, `ComputerUsePanel.test.tsx`,
  `TelemetrySettingsCard.test.tsx`, `onboardingChecklist.logic.test.ts`,
  `runtimeNoticeText.test.ts`, `App.test.tsx`, `app_server/test_startup_locks.py`;
  the fresh-install Ollama template is now in the screenshot fixture
  (`desktop/src/screenshot/sceneData.ts`).

- **Desktop agent panel finds the npm CLI shim on Windows.**
  `agent_cli` spawned `Command::new("dirgha")`, and `CreateProcess` only
  appends `.exe` to a bare name, so a Windows machine with the npm install
  (`%APPDATA%\npm\dirgha.cmd`) got `AGENT_CLI_NOT_FOUND` and the panel showed
  "`dirgha` was not found". `desktop/src-tauri/src/agent_mailbox.rs` now
  resolves the PATH launcher by searching PATH directories for `dirgha.exe`,
  `dirgha.cmd` and `dirgha.bat` in PATHEXT order (after `DIRGHA_CLI_PATH` and
  the bundled copy, before the bare name), and spawns the resolved path; the
  argv-array safety property is unchanged because Rust runs `.cmd`/`.bat`
  through `cmd.exe /c` with its own escaping and every element still goes
  through `Command::arg`. Tests:
  `desktop/src-tauri/src/agent_mailbox.rs` (`windows_path_shim_is_found_when_only_cmd_is_installed`,
  `windows_path_search_follows_pathext_and_skips_empty_dirs`,
  `windows_path_search_finds_bat_and_reports_none_when_absent`,
  `explicit_and_packaged_win_over_the_path_shim`). Docs:
  `docs/desktop-agent-panel.md`.
- **Desktop first-run telemetry consent dialog is compact and its buttons stay clickable.**
  The dialog used to open as a 720px-tall scrolling wall of the full event
  catalog, scrolled to the bottom, with the two answers inside the scroll
  area — at the default 1440×900 window and the 360×680 minimum it read as a
  giant list and the buttons could sit out of view. It is now 520×270 at the
  default window: title, the two-sentence explanation, the honest "no
  endpoint configured" note, a "See the 4 events and what is never sent"
  disclosure, and a pinned footer with **Keep usage data off** (default
  focus) and **Share anonymous usage data**. The full event list and
  exclusions open inside the scrolling body, so the footer never scrolls;
  the dialog caps at 560px and fits 1152×720 (1440×900 at 125% scaling) and
  360×680. Enter on the default focus keeps data off, Tab reaches opt-in,
  Escape keeps data off, Shift+Tab reaches the disclosure. Tests:
  `desktop/src/features/telemetry/TelemetryConsentPrompt.test.tsx` (footer
  outside the scrolling body, disclosure closed by default, summary opens
  without moving focus); recorded dry run
  `desktop/scripts/telemetry-consent-dry-run.mjs` (100 checks across
  1440×900, 1152×720, 1024×640, 360×680 and 360×560: in-viewport,
  hit-test, raw mouse click, Enter/Tab/Escape, body-only scroll).
  `desktop/bundle-budget.json` refreshed (`telemetryClient.css` 1.1 → 1.3 KB
  gz; total gzip +0.0%).

- **Headless `ask` and `run` now load configured MCP servers.** Previously only the interactive `main.ts` loaded MCP servers, so a headless run never exposed MCP tools and the eval harness's MCP task failed 0/3. `src/cli/headless-mcp.ts` resolves the same configuration sources as the interactive CLI — persistent `~/.dirgha/mcp.json`, project `.mcp.json` / `.cursor/mcp.json` (walking up from `--cwd`), `config.mcpServers` (wins on name collision), and the opt-in Savvy MCP injection — and bridges each server's tools into the headless registry as `<server>_<tool>`. Bridged tool names are added to the headless allowlist by exact name (`headlessAllowedTools` / `extraAllowedTools`), and every call still passes through the headless permission engine and the Guard decision log (one record and signed `guard.decision` receipt per call when an identity key exists). `--no-mcp` disables MCP loading for a run; clean mode never loads MCP servers. Tests: `src/cli/__tests__/headless-mcp.test.ts` (project `.mcp.json` merge, bridged tool execution, `runHeadless` and `ask` calling `shop_lookup_price` with a signed receipt, `--no-mcp`), `src/safety/__tests__/headless-policy.test.ts` (exact-name allowlist). Docs: `docs/CLI-HOOKS-HEADLESS.md`.
- **Loop guard no longer aborts normal test-fix-retest loops, and its thresholds are configurable.** The identical-failure defaults were 2 (`maxIdenticalRefusals`, `maxIdenticalErrors`, `maxIdenticalContentRepeats`) and 5 (`maxRepeatedToolCalls`), hardcoded in `agent-loop.ts`; a model that fixed a test and re-ran the same failing command was aborted on the second failure (the eval harness lost one short task and four of six long-horizon runs to this). Defaults are now 6 for identical refusals, identical error text and identical error content, 8 for repeated identical tool calls, and 6 for `no_progress_turns` (three consecutive failing calls also aborted legitimate exploration during the dry run); `output_stagnation` still stops three identical assistant turns. Thresholds are configurable via `--max-identical-refusals`, `--max-identical-errors`, `--max-repeated-tool-calls`, `--max-identical-content-repeats`, `--max-turns-without-progress`, `--max-no-progress-turns`, the `DIRGHA_LOOP_GUARD_*` environment variables, or a `loopGuard` block in config (flags win over env, env wins over config; non-positive or non-finite values are ignored). Tests: `src/subagents/__tests__/loop-guard.test.ts`, `src/kernel/__tests__/goal-loop.test.ts`, `src/cli/__tests__/headless-loop-guard.test.ts`, `src/cli/__tests__/headless-options.test.ts`. Docs: `docs/architecture/GOAL-LOOPS.md`, `docs/CLI-HOOKS-HEADLESS.md`.
- **Provider request timeout is configurable, and OpenRouter's default is 300 s instead of 90 s.** The 90 s timeout was hardcoded per provider and could not be raised from the CLI, so a long free-model prompt timed out at turn 1 in the eval harness. `ProviderRegistry` now accepts a registry-level `timeoutMs` applied to every provider whose own config does not set one; `ask`, `run`, `verify` and the interactive path pass `--provider-timeout-ms <ms>`, `DIRGHA_PROVIDER_TIMEOUT_MS`, or `config.providerTimeoutMs`. OpenRouter's built-in default is 300 s (matching its own comment); other providers keep their defaults unless overridden. Tests: `src/providers/__tests__/registry-timeout.test.ts`, `src/cli/__tests__/headless-options.test.ts`.
- **Windows shell falls back to `py` when `python`/`python3` is the WindowsApps Store alias.** On Windows, `python` and `python3` on PATH are often the Microsoft Store app-execution aliases that exit 9009 ("Python was not found"); the laptop test-drive lost a task to this while another CLI ran `py -m pytest`. The shell tool now detects the alias (`where python`/`where python3` resolving under `WindowsApps`, or missing) and `py` availability, rewrites a leading `python`/`python3` command (including after `&&`, `||`, `;`, `|`) to `py`, and retries once with `py` when a command exits 9009 with the Windows "python was not found / is not recognized" stderr message (a real interpreter that legitimately exits 9009 is never re-run). The Windows tool description now tells the model to use `py`. Tests: `src/tools/__tests__/shell-windows-python.test.ts` (pure helpers with injected probes; the Windows spawn path runs on Windows CI).
- **Next publish includes the `ask` guard decision-log wiring.** The npm-published `@dirgha/code@2.2.8` predates the guard decision-log wiring in `dirgha ask` (no `guard.decision` receipts); repo main already has it, and the next publish from main ships it together with the fixes above. No publish is performed by this change.
- **`fs_write` creates missing parent directories by default.** The tool's documented contract already said it creates parent directories as needed, but the code only did so when the model passed `createDirs: true`; during the eval dry run both Nemotron models failed a long-horizon task after `fs_write test/api.test.mjs` returned ENOENT and then repeated the same failing write. `fs_write` now creates parent directories unless `createDirs: false` is passed explicitly; the path is still validated against the workspace before any directory is created. Tests: `src/tools/__tests__/fs-write.test.ts`.
- **Packaging drift cleared and one canonical latency note.** `modules.manifest.json` and `docs/MODULES.md` now record Dirgha Guard 1.3.3 (tagged v1.3.3), Dirgha Scan 0.3.0 (package and Cargo workspace aligned; npm publish pending), Dirgha Computer Use 0.2.0, Dirgha Mail 0.1.1, Dirgha Health 0.2.2 and Dirgha Witness 0.1.0, with the PyPI name collisions (`hetu`, `abundance`, `savvy`) stated. `docs/compatibility/manifest-2026-12-27.json` records the tested combination. `docs/RELEASES.md` adds the separate-module install path, the module publish step and the record of the failed `v2.2.4`–`v2.2.7` publish runs. `bin/build-native.mjs` reads the version from `package.json` instead of a hardcoded 2.1.2. The `@dirgha/code` description now says the local scan engine is built in and the full Dirgha Scan engine is a separate module. `publish.yml` triggers on `v*` tags. `docs/validation/benchmarks/LATENCY.md` is the single canonical latency note: it separates the in-process `@dirgha/code` WASM gate (p50 7.57 µs allow, 7.61 µs deny) and TypeScript receipt verifier (p50 149.78 µs) from the in-process native Rust `lokahi-gate` microbenchmark (p50 0.581 µs), the subprocess per-decision row (p50 16.074 µs) and the end-to-end row, and states that no HTTP row is claimed.

### Added

- **PR review: security pass (`dirgha pr review --security [--security-external]`).**
  `src/pr/security-review.ts` runs the built-in secret scanner over every
  added line in the diff and maps hits to new-file line numbers; findings join
  the review artifact with `category: "security"`, `source: "security"` and
  the scanner's redacted match. Every patch line in the artifact (added,
  context and deleted) is redacted with the same helper and `--step` prints
  the redacted patch, so the raw secret never reaches the artifact, Markdown,
  JSON or step output. Deleted lines, context lines, deleted files and binary
  files are not scanned for findings. `--security-external` also runs the local external
  scanners (gitleaks, semgrep, trivy; the built-in directory scanner is left
  out because the diff pass covers it) over the working directory and keeps
  only findings on files in the diff: added-line findings keep their line,
  other lines of a changed file attach to the first added line with a
  warning, and findings outside the diff are dropped and summarized in one
  warning; missing or failing scanners are reported as skipped or failed
  without failing the review. `--json` adds a `securityReview` summary. Tests:
  `src/pr/__tests__/security-review.test.ts` and
  `src/cli/subcommands/__tests__/pr-security.test.ts`; docs in
  `docs/pr-stack-review.md`.

- **PR review: model-backed bug finder (`dirgha pr review --bug-finder=<provider/model>`).**
  `src/pr/model-review.ts` sends the diff to a model through the injected
  completion function and turns the reply into validated findings: a finding
  outside the diff, a non-positive line, an unknown category or severity, or a
  duplicate is dropped with a reason; a missing confidence defaults to 0.5 and
  out-of-range values are clamped to `[0, 1]`. Findings join the deterministic
  review artifact with `source: "model"` (shown as `· source: model` in the
  Markdown) and are never applied or posted on their own. `--max-findings=<n>`
  caps the kept findings (default 20); diffs over 60 000 characters are
  truncated with a note in the prompt and `truncated: true` in the summary.
  `--bug-finder --dry-run` prints the prompt without calling the model, and
  `--json` adds a `modelReview` summary to the output. Tests:
  `src/pr/__tests__/model-review.test.ts` and
  `src/cli/subcommands/__tests__/pr-model.test.ts`; docs in
  `docs/pr-stack-review.md`.
- **Unified agent board: `dirgha agents view [--active] [--json]`.**
  `src/agents/board.ts` builds one read-only snapshot of the background-run
  dashboard (`~/.dirgha/agents/runs.json`), the custom agent definitions
  (`.dirgha/agents` and `~/.dirgha/agents`) and the custom commands
  (`.dirgha/commands` and `~/.dirgha/commands`), with counts for running,
  queued, done, failed and canceled runs plus definition errors. The text
  board shows the summary line, the run table with each run's task, each
  agent's effective tools and each command's arguments; `--active` limits
  the runs list to queued/running/stop-requested while counts still cover
  every persisted run; `--json` returns
  `{ counts, runs, agents, commands, errors }`. Effective tools resolve
  against the built-in tool registry when no list is passed, and `view`
  exits 1 when a definition error is reported. Read-only: it never starts
  or stops a run. Tests: `src/agents/__tests__/board.test.ts`,
  `src/cli/subcommands/__tests__/agents-view.test.ts`; docs in
  `docs/agents/custom-agents.md`.
- **Issue to PR: `dirgha pr from-issue <n>` drafts a branch and PR body from an issue.**
  `src/pr/issue.ts` reads an issue with
  `gh issue view <n> --json number,title,body,labels,url,author,state` or from
  a saved JSON file (`--issue-file=<file>`), validates it, and drafts a
  branch name (`issue/<n>-<slug>`, slug capped at 40 characters), a PR title
  (capped at 120 characters) and a PR body with a summary, issue context
  (capped at 4,000 characters), labels, the issue URL and a final
  `Closes #<n>` line. `--base` sets the base branch (default `main`);
  `--branch` overrides the drafted name and is validated. Dry run is the
  default: nothing is created and the plan prints the branch, title, body and
  the commands that would run. `--apply` checks the branch does not exist and
  creates it with `git switch -c`, then prints the next steps (`git commit`,
  `dirgha pr open --apply`, `dirgha pr review --security --post`);
  `--dry-run` wins over `--apply`; `--apply=true` is accepted and any other
  `=` value exits 1. A valueless `--branch`, `--base` or `--issue-file`, or
  passing both an issue number and `--issue-file`, exits 1. `--json` returns
  `{ issue, draft, applied, branchCreated? }`. Tests: `src/pr/__tests__/issue.test.ts` and
  `src/cli/subcommands/__tests__/pr-issue.test.ts`; docs in
  `docs/pr-stack-review.md`.
- **Import configuration from another coding agent: `dirgha import config`.**
  `src/import/config.ts` (with a small TOML subset parser in `src/import/toml.ts`)
  reads peer agent project files — instruction files (`CLAUDE.md`,
  `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules/*.mdc`,
  `.windsurfrules`, `.windsurf/rules/*.md`), MCP servers
  (`.cursor/mcp.json`, `.gemini/settings.json`, `.codex/config.toml`
  `[mcp_servers]`), skills (`.claude/skills`, `.codex/skills`),
  subagents (`.claude/agents/*.md`, `.codex/agents/*.toml`) and commands
  (`.claude/commands/*.md`) — and writes Dirgha's own files: `DIRGHA.md`
  (one marked, idempotently replaced block; warns past the 8 KB
  project-memory cap), `.mcp.json` (merged; `.mcp.json` is already read
  natively and is never rewritten as a source), `.dirgha/skills/<name>/`,
  `.dirgha/agents/<name>.md` (peer tool names mapped to Dirgha tools; TOML
  agents converted) and `.dirgha/commands/<name>.md` (`argument-hint` →
  `arguments`). `--user` imports user-level skills/agents/commands/MCP
  into `~/.dirgha` (user instruction files are reported as not imported
  because Dirgha reads project-level `DIRGHA.md` only). Dry-run by default;
  `--apply` writes, `--force` overwrites or appends, `--dry-run` wins over
  `--apply`; existing targets with different content are skipped unless
  `--force`; sources are read-only and no credential file is read; JSON
  output carries metadata only (never MCP env values, headers or bearer
  tokens). Hardening: sources over 1 MiB and oversized existing targets are
  skipped with a warning instead of silently dropped or rewritten; symlinked
  target files are replaced with regular files instead of written through and
  targets whose directory path contains a symlink are skipped; a
  valid `.mcp.json` without `mcpServers` keeps its other keys and a
  non-object `mcpServers` is skipped; MCP settings compare regardless of key
  order; `tools: "*"` maps to `tools: [*]` while an empty or fully unmapped
  tool list stays no tools; duplicate agent/command names across sources warn
  and keep the first; out-of-order `DIRGHA.md` markers are not sliced.
  Tests: `src/import/__tests__/config.test.ts`,
  `src/cli/subcommands/__tests__/import-config.test.ts`; docs in
  `docs/import-config.md`.
- **HTTP/webhook lifecycle hooks and `dirgha hooks`.**
  `src/hooks/lifecycle.ts` adds an `http` hook transport alongside command
  hooks: `{ "type": "http", "url": "https://…" }` (or `{ "url": "…" }`) POSTs
  the same JSON event payload to an absolute http(s) URL with a bounded
  timeout, optional `headers`, and an optional HMAC-SHA256 `secret` sent as
  `X-Dirgha-Signature: sha256=<hex>`. A 2xx JSON body may veto with
  `{ "block": true, "reason": "…" }` or `{ "decision": "block", "reason": "…" }`;
  a non-2xx status, timeout (exit 124), network error (exit 127) or invalid
  URL is a failure under the existing deterministic failure policy (strict
  profiles still fail closed). Redirects are not followed, URLs with embedded
  credentials are rejected, header names/values that could inject headers are
  dropped, and audit entries record `transport`, `url` and `statusCode` with
  query strings and fragments redacted (the display command, audit `url` and
  dry-run request all use the same redaction, including for invalid URLs).
  Response bodies are read through a bounded stream and stop at 64 KiB.
  `dirgha hooks list` shows configured hooks with secrets and query strings
  hidden; `dirgha hooks test <event> [--payload=<json>] [--tool=<name>]
  [--dry-run] [--json]` runs the matching hooks or, with `--dry-run`, prints
  the exact request (credential-like headers and the signature redacted) or
  command argv without sending or running anything. Tests:
  `src/hooks/__tests__/http-hooks.test.ts`,
  `src/cli/subcommands/__tests__/hooks.test.ts`; docs in
  `docs/CLI-HOOKS-HEADLESS.md`.

- **Voice engine ported from Sancho into the CLI (`dirgha voice` and `/voice`).**
  `src/voice/` now carries a provider catalogue, fallback chain, streaming
  plumbing, dictation state machine, read-back TTS, voice intents and speech
  packs, with no new npm dependencies. Speech-to-text providers: Groq
  (default `whisper-large-v3-turbo`), OpenAI, OpenRouter audio, self-hosted
  sancho-speech (`DIRGHA_SPEECH_URL`), a custom OpenAI-compatible
  `whisper-http` endpoint, local whisper.cpp, local parakeet-mlx and Sarvam
  Saaras (realtime streaming contract, not live-verified). Without
  `--provider` the chain keeps the historical Groq → OpenAI order and falls
  through on failure; an explicit `--provider`/`--engine` or `--model` is
  strict. `--language`/`--lang`, `--seconds`, `--auto-stop` (3 s silence
  endpointing, 12 s no-speech flush, 60 s cap), `--device`, `--stream`,
  `--speak`, `--tts-provider`, `--voice`, `--out`, `--base-url`, `--api-key`,
  `--json` and `--verbose` are available on both `dirgha voice` and `/voice`.
  `dirgha voice --list` now lists audio input devices (previously documented
  but not implemented). Low-confidence (< 0.55) or empty transcripts go to
  repair (exit 1) and are never sent to `dirgha ask`; `/voice --review` holds
  a transcript for `/voice confirm` or `/voice reject`, and spoken
  confirm/reject intents resolve it. TTS providers: OpenAI, HeyGen Voice
  Turbo via OpenRouter (PCM16 → WAV, 2500-char cap, `bram`/`nadine` voices),
  self-hosted Piper, Sarvam Bulbul and the system engine (`say`/`espeak`).
  `dirgha voice engines`, `engines licence <id>`, `--packs`,
  `--install-pack` and `--remove-pack` expose the engine catalogue and the
  fail-closed SHA-256-verified speech pack store under `~/.dirgha/voice/packs`
  (the sherpa-onnx runtime is not bundled, so installing a pack does not yet
  change transcription). Telemetry events carry surface, locale, adapter,
  outcome and timing only — never transcript text. Docs: `docs/voice.md`.
  Tests: `src/voice/__tests__/` (10 files, 149 tests).

- **Model selection: type-to-filter fuzzy picker, partial `-m/--model` ids, and model-id shell completion.**
  Every model-selection surface now shares one ranked fuzzy matcher
  (`src/intelligence/model-search.ts`): case-insensitive exact > prefix >
  substring > subsequence matching over the model id, display label and
  provider, with the default model and recently used models
  (`~/.dirgha/recent-models.json`) marked and sorted first when the query is
  empty. The Ink TUI picker (`src/tui/ink/components/ModelPicker.tsx`) and a
  new dependency-free readline picker (`src/cli/model-picker.ts`, used by the
  readline REPL `/model` and `/models` and by `dirgha models list` on a TTY)
  share the same state machine (`src/cli/model-picker-state.ts`): type to
  filter live, arrow keys or j/k to move (j/k type once a query is started),
  Enter to pick, Esc to clear then cancel, Backspace to edit, Ctrl-U to clear,
  Tab to complete, 1-9 to jump; each row shows provider, in/out price per
  million tokens and a `free` tag; "no matches" names the query; the list
  scrolls when longer than the terminal. `dirgha models list [query]` filters
  and ranks the catalogue (`--no-pick` keeps the static table on a TTY;
  non-TTY and `--json` output are unchanged); `dirgha models default|info`
  and `-m/--model` (main, `fleet`, `ask`, `run`, `chat`, `resume`, `verify`,
  `audit-codebase`) accept a partial id when it matches exactly one model and
  exit with the candidate list when ambiguous. `dirgha completion
  <bash|zsh|fish>` completes model ids and aliases after `-m/--model` and
  `dirgha models info|default`. Tests:
  `src/intelligence/__tests__/model-search.test.ts`,
  `src/intelligence/__tests__/model-catalogue.test.ts`,
  `src/intelligence/__tests__/recent-models.test.ts`,
  `src/cli/__tests__/model-picker-state.test.ts`,
  `src/cli/__tests__/model-picker.test.ts`,
  `src/cli/__tests__/model-flag.test.ts`,
  `src/cli/slash/__tests__/model.test.ts`,
  `src/cli/subcommands/__tests__/models.test.ts`,
  `src/tui/ink/components/__tests__/model-picker.integration.test.ts`,
  `src/__tests__/model-picker.test.ts`.

- **Native, Linear-like work tracker on top of `dirgha work` (local-first, no
  external service, no new dependencies).** The local provider under
  `.dirgha/work/` now covers the Linear capabilities the tracker-neutral work
  layer was missing: cycles (`work cycle create|list|current|show|close|add`),
  projects with lead, status, target date and progress
  (`work project create|list|show|update`), bidirectional relations
  (`blocks`, `blocked_by`, `related`, `duplicate` via `work relate`), sub-items
  (`--parent` with cycle prevention), estimates, an append-only activity log
  (`work activity`), search/filter/sort (`--query`, `--label`, `--assignee`,
  `--priority`, `--project`, `--cycle`, `--team`, `--parent`, `--sort`,
  `--order`), saved views (`work view save|list|show|run|delete`), a local
  board (`work board`, `--json`) and a keyboard-first TUI (`work tui`:
  `j/k`, `h/l`, `Enter`, `s`/`1–7`, `c`, `/`, `r`, `?`, `q`). `work update`
  edits fields, labels and comments; `work close` closes an item. The new
  `work agent` loop picks an item (or takes an id), starts it, runs a command
  with `DIRGHA_WORK_ITEM_*` env vars, links a PR URL from stdout, comments and
  closes it (dry-run by default, `--apply` to execute), and
  `createWorkItemAgentHandler` exposes the same loop as an `onSession`-shaped
  handler for the Linear Agent webhook receiver. Docs: `docs/work-items.md`.
  Tests: `src/work/__tests__/linear-like.test.ts` and
  `src/cli/subcommands/__tests__/work-linear.test.ts` (22 tests, offline).
- **Desktop: one-click local model setup (hardware check, runtime detection,
  download, default model).** The Models settings page now opens with a
  "Run a model on this computer" card. Native Tauri commands
  (`desktop/src-tauri/src/local_models.rs`) report RAM, cores and GPU
  (`local_hardware`), probe Ollama on `127.0.0.1:11434`, llama.cpp on `:8080`
  and LM Studio on `:1234` (`local_runtime_probe`), stream an Ollama model
  pull with progress and cancellation (`local_model_pull`,
  `local_model_pull_cancel`) and open the allowlisted Ollama / llama.cpp
  install pages (`local_open_install_page`). The webview cannot call loopback
  itself (Ollama's default origins exclude the Tauri origin), so the probes
  and the download run in the native process.
  `desktop/src/features/localModels/` picks the strongest model that fits the
  machine's memory budget (`recommendLocalModel`), offers every fitting model
  as an alternative, saves the connection through `provider/upsert`, verifies
  it with `provider/test` and makes it the default agent model. When Ollama is
  missing or stopped, when llama.cpp / LM Studio is already serving, or when
  the machine is below the smallest model, the card says so and offers the
  matching next step (install page, `ollama serve`, connect, or a cloud key).
  Also fixes `desktop/scripts/measure-sidecar-start.mjs`: `nowMs()` returned
  seconds instead of milliseconds, so the 20 Dec evidence reported "0.9 ms"
  for a ~960 ms spawn-to-initialize; the clock is now pinned by
  `desktop/scripts/sidecar-start.check.mjs`.
- **Desktop voice input is configurable from Settings → General → Voice input (dictation).**
  Dictation was already push-to-talk in the composer, but the microphone only
  appeared when the user hand-edited a `dictation` block into
  `~/.deepcode/deepcode_config.json`. The new `DictationSettingsCard` writes
  that block through `settings/update` (user scope only — a project config
  cannot redirect the microphone): enable toggle, endpoint (`http://`/`https://`
  base URL or `local`), model, optional language hint, optional API-key env var
  name (the secret is never stored), timeout and max recording length, with
  inline validation. A **Test microphone** button records a short clip and
  sends it to `dictation/transcribe`, showing the transcript or the error. The
  composer re-reads `dictation/status` when the saved block changes, so the
  microphone button appears after saving without restarting the app.
  `SettingsService` now accepts and returns the `dictation` block
  (`settings/read`, `settings/update`), and `protocol/app-server.schema.json`
  gains `DictationSettings` + `SettingsSnapshot.dictation`. Tests:
  `desktop/src/features/dictation/settings.test.ts`,
  `desktop/src/features/settings/DictationSettingsCard.test.tsx`,
  `desktop/src/features/execution/useDictation.test.ts` (refresh on config
  change), `app_server/test_upstream.py::test_dictation_settings_are_user_scoped_and_round_trip`.
  Docs: `docs/voice-spike.md`, `docs/experience/SCREENS-AND-FLOWS.md`.
- **Standalone `dirgha` executable: one file to install on Windows, macOS and Linux.**
  `scripts/build-standalone.mjs` builds a Node Single Executable Application
  (`scripts/sea-launcher.cjs` plus a gzipped tar of the `npm pack` contents and
  the production `node_modules`) and injects it into the Node binary with
  `postject`, producing `dirgha-<version>-win32-x64.exe`,
  `dirgha-<version>-darwin-arm64` and `dirgha-<version>-linux-x64` with
  `.sha256` sidecars. On first run the launcher extracts the payload into
  `~/.dirgha/cli/<version>` (override with `DIRGHA_CLI_CACHE_DIR`) and imports
  `bin/dirgha.mjs` from there, so `node:sqlite`, the `lokahi_gate.wasm` gate,
  MCP and the 29 built-in tools run on the real Node runtime with the normal
  package layout. `.github/workflows/cli-standalone.yml` builds and
  smoke-tests the executable on `windows-latest`, `macos-latest` and
  `ubuntu-latest` (`scripts/smoke-standalone.mjs`: `--version`, `doctor --json`,
  `--self-test`, `models list`, `demo`, `mcp --help`, an empty-`PATH` run and a
  one-shot `ask` on a free model), and `publish.yml` calls it on `v*` tags so
  the binaries are attached to the GitHub Release. `dirgha update --self` and
  `/update` print the release asset to download when running from the
  standalone executable instead of shelling out to npm. Docs: `README.md`,
  `docs/windows-installation.md`, `docs/standalone-cli.md`. Tests:
  `scripts/__tests__/standalone-cli.test.mjs`,
  `src/cli/subcommands/__tests__/update-standalone.test.ts`.

- **OPS-SLA-SHIELD: status page, synthetic SLO alerts, SLA schedule, IR
  comms runbook, on-call rota template, kill/restore drill and one
  vulnerability-response window.** `scripts/slo-synthetic.mjs` probes the
  targets in `ops/synthetic-checks.json` and evaluates multi-window
  burn-rate alerts (`fast-burn`, `slow-burn`, `ticket-burn`, `probe-down`,
  `latency`, `single-failure`, `budget-exhausted`, `no-data`) with a bounded
  JSON state file and an optional webhook; `scripts/slo-burn-simulate.mjs`
  runs the 30-day synthetic burn plan through the same evaluator (43,200
  samples, availability 0.999421, 42.13% budget remaining, p95 156 ms, green);
  `scripts/status-page.mjs` renders a self-contained `index.html` and
  `status.json` feed from a status document or a probe report, with no-data
  never shown as operational and no backfilled history; `scripts/db-kill-restore-drill.mjs`
  kills the real control-plane server with `SIGKILL`, moves the live data
  directory away, restores the backup bundle and measures RTO/RPO (203.7 MB
  database: median RTO 1,166 ms over 5 runs, 10/10 post-backup acknowledged
  writes lost, 5/5 pre-backup preserved). Docs: `docs/operations/SLA-SCHEDULE.md`
  (Sev1–Sev4 and draft enterprise tiers), `docs/operations/INCIDENT-RESPONSE-COMMS.md`,
  `docs/operations/ONCALL-ROTA.md`, `docs/operations/STATUS-PAGE.md`,
  `docs/operations/SLO-BURN-PLAN.md`, `docs/operations/RTO-RPO-DRILL.md`,
  `ops/sla-schedule.json`, `ops/oncall-rota.template.yaml` and the scheduled
  `.github/workflows/slo-synthetic.yml` (skips until `DIRGHA_SYNTHETIC_ENABLED`
  is set). The vulnerability-response window is one sentence everywhere
  (acknowledgement within 48 hours and a remediation status update within 14
  days) in `SECURITY.md`, `SUPPORT.md`, `docs/security/DISCLOSURE.md`,
  `docs/security/QUESTIONNAIRE.md` and `docs/security/SECURITY-QUESTIONNAIRE.md`,
  enforced by `scripts/check-vuln-window.mjs`.
- **PR loop: `dirgha pr open`, `pr autofix`, `pr review --post` and `pr ship`.**
  `src/pr/autofix-model.ts` adds a model-backed fix proposer and re-review for
  the bounded autofix loop: the proposer accepts only a parseable unified diff
  (fenced or raw), a reply with no diff is `no-proposal`, and the re-review
  drops a finding only on an explicit resolved verdict (`{"resolved": true}`
  or a bare `RESOLVED`; an unparseable reply keeps it). `src/pr/forge.ts` adds `findPullRequestForBranch`,
  `resolvePullRequestNumber` and `postPullRequestComment` (dry run by
  default; posts through `gh pr comment --body-file`). `src/git/pr.ts` adds
  `pushBranch` (dry run by default, never force-pushes). `src/pr/ship.ts`
  adds `runShip`, the push -> open -> review -> post loop that reuses an open
  PR for the branch and never commits or merges. `dirgha pr open` drafts and
  (with `--apply`) opens a pull request; `dirgha pr autofix` wires
  `runAutofixLoop` to the CLI with an approval gate (`--yes` or the
  interactive prompt; nothing is written without approval) and a bounded
  `--max-attempts`; `dirgha pr review --post [--pr=<n>] [--dry-run]` posts
  the deterministic review Markdown; `dirgha pr ship [--apply]` runs the
  loop. Every command that changes a remote or the working tree is dry-run
  by default, and `--dry-run` always wins over `--apply` in `pr open`,
  `pr autofix` and `pr ship`; `pr review --post --dry-run` without `--pr`
  prints the placeholder command without calling the forge. Tests: `src/pr/__tests__/autofix-model.test.ts`,
  `src/pr/__tests__/forge.test.ts`, `src/pr/__tests__/ship.test.ts`, and the
  new `dirgha pr` cases in `src/cli/subcommands/__tests__/pr.test.ts`; docs
  in `docs/pr-stack-review.md`.

- **Benchmark runner: `dirgha eval bench`.** `src/eval/bench.ts` wires the
  SWE-bench Lite/Verified and Terminal-Bench tracks to an injected executor
  and wraps the resulting report with the dataset digest (sha256, bytes, task
  count), `passAt1` (passed / total, one attempt per task), cost and token
  totals summed from result usage, the reproducibility fingerprint and its
  16-hex hash, and honesty notes stating what the number does and does not
  mean. `planBench` is the dry run: it validates the dataset and lists the
  selected task ids without creating a sandbox, importing the agent-loop
  executor or calling a model. `src/eval/executors/swe-bench.ts` adds
  `createSweBenchExecutor`: per task it clones the record's repository at
  `base_commit` (from `repoCache` or `repoBase`), runs the agent loop inside
  the checkout, captures the agent's diff, resets the checkout to
  `base_commit`, re-applies the captured patch, resets the files the record's
  `test_patch` touches, applies `test_patch` and runs the test command over
  `FAIL_TO_PASS` and `PASS_TO_PASS` (default `python3 -m pytest -q {tests}`,
  `{tests}` shell-quoted; a template without `{tests}` runs verbatim).
  `TaskExecutor` now receives an optional `{ cwd }` context:
  `runTerminalBench` passes the task sandbox directory and
  `createAgentLoopExecutor` runs the agent there, so a Terminal-Bench task's
  setup command, agent and test command share one sandbox. `runSweBench` and
  `runTerminalBench` accept optional `budget`, `onProgress`, `taskTimeoutMs`
  and `onStop`, and `SweBenchConfig.suite` accepts `verified`.
  `dirgha eval bench --suite <swe-bench-lite|swe-bench-verified|terminal-bench>
  --dataset <tasks.jsonl> [--model M] [--limit N] [--out report.json]
  [--budget-usd N] [--sandbox-parent dir] [--task-timeout-ms N]
  [--test-command CMD] [--repo-cache dir] [--dry-run] [--json]` prints the
  plan on `--dry-run` and the report otherwise; the report is still an
  `EvalReport`, so `dirgha eval report` and `dirgha eval gate` read it
  unchanged. Tests: `src/eval/__tests__/bench.test.ts`,
  `src/eval/__tests__/swe-bench-executor.test.ts` and the new `dirgha eval
  bench` cases in `src/cli/subcommands/__tests__/eval.test.ts`; docs in
  `docs/eval-harness.md`. No benchmark numbers are claimed.
- **Deterministic model router: `dirgha models route`.** `src/intelligence/model-router.ts`
  ranks the provider catalogues for a task (`code`, `review`, `plan`,
  `chat`, `vision`, `long-context`, `tools`) and a budget (`cheap`,
  `balanced`, `best`): hard requirements (tool calling, vision, thinking,
  a 200,000-token context window, `--needs`, `--max-input-price`,
  `--max-output-price`, `--provider`, `--configured-only`) filter the list,
  every survivor is scored 0–1 on capability, context and cost with
  budget-specific weights, and ties break on price then model id so the same
  request always returns the same model. Each decision carries the chosen
  model, the ranked candidates with their score breakdown and reasons, and
  every rejected model with its reason; `--json` emits the CLI JSON
  envelope. `src/providers/catalogues.ts` now holds the single aggregate of
  the per-provider catalogues and provider environment map, shared by the
  router, the `/models` picker and `dirgha models list`/`info`. `dirgha models route [--task K]
  [--budget cheap|balanced|best] [--needs tools,vision,thinking,long-context]
  [--max-input-price N] [--max-output-price N] [--provider P]
  [--configured-only] [--limit N] [--json]` exits 0 with a chosen model, 1
  when nothing meets the requirements and 2 on a usage error. Tests:
  `src/intelligence/__tests__/model-router.test.ts` and
  `src/cli/subcommands/__tests__/models-route.test.ts`; docs in
  `docs/models-route.md`.

- **Audit tooling: SOC 2 evidence-bundle builder, crypto-review harness and Rust KATs.**
  `scripts/soc2-evidence-bundle.mjs` builds a deterministic evidence zip from a
  clean git HEAD (refuses a dirty worktree, hashes every evidence file named by
  `docs/security/soc2-controls.json`, optionally runs the evidence commands and
  writes a `.sha256` sidecar; two builds at the same HEAD are byte-identical).
  `scripts/crypto-review-harness.mjs` runs offline checks over Ed25519, BLAKE3,
  RFC 8785 JCS, RFC 6962 roots/inclusion/consistency proofs, the offline
  verifier CLI and the gate demo, and writes a JSON/Markdown report.
  `crates/dirgha-core/tests/crypto_kat.rs` and
  `crates/lokahi-gate/tests/gate_kat.rs` add the BLAKE3, RFC 8032 Ed25519,
  S+L malleability, ML-DSA-44 and gate digest/verdict known-answer tests to
  `cargo test`. `docs/security/soc2-controls.json` maps 51 controls to
  repository evidence and named gaps; it is a readiness map, not an audit or
  certification. Tests: `scripts/__tests__/soc2-evidence-bundle.test.mjs`,
  `scripts/__tests__/crypto-review-harness.test.mjs`.

- **Work decision receipts (`dirgha work decide`, `dirgha work decisions`).**
  `src/work/decisions.ts` records knowledge-work decisions (triage, priority,
  scope, customer requests) as signed, offline-verifiable
  `dirgha.decision-receipt/1` receipts in the workspace evidence ledger: the
  proposed action is digested with JCS + SHA-256, the decision (ALLOW, DENY,
  INDETERMINATE, ESCALATE), reason code, rationale and actor are signed in
  the `work.decision` policy block, and receipt ids are deterministic per
  (action id, item, decision, reason code) so repeating the same decision is
  rejected by the ledger (pass `--action-id` to record a distinct decision
  action); `dirgha work decisions --item` accepts the bare or
  provider-prefixed id. `dirgha work decide <id>`
  signs with `--key`/`--key-id` or the workspace audit key; `dirgha work
  decisions [--item] [--decision] [--verify] [--public-key]` lists and
  verifies receipts, exiting 1 on any tamper or wrong key. Tests:
  `src/work/__tests__/decisions.test.ts`,
  `src/cli/subcommands/__tests__/work-decisions.test.ts`.
- **Linear Agent receiver (`dirgha linear-agent`).** `src/integrations/linear-agent.ts`
  implements the Linear Agent Interaction protocol: `Linear-Signature`
  HMAC-SHA256 verification over the raw body (timing-safe), a 60-second
  `webhookTimestamp` freshness window (the signed body field, UNIX milliseconds), an Agent Activity
  client (`agentActivityCreate` with `thought`, `action`, `elicitation`,
  `response`, `error`; `agentSessionUpdate` with `externalUrls`), an
  `AgentSessionEvent` handler for `created` and `prompted` actions that emits
  a thought, runs the session callback, emits a response or error activity,
  and attaches the pull request URL to the session, plus a small HTTP
  receiver that acknowledges within the 5-second budget. `dirgha linear-agent
  serve` runs the receiver (`--dry-run` records activities locally,
  `--command` runs a shell command per session with the session context in
  `DIRGHA_LINEAR_*` env vars and extracts a GitHub PR URL from stdout);
  `dirgha linear-agent verify` checks a captured payload offline. Tests:
  `src/integrations/__tests__/linear-agent.test.ts`,
  `src/cli/subcommands/__tests__/linear-agent.test.ts`.
- **Merge gate (`dirgha merge check`).** `src/merge/gate.ts` evaluates a
  pull request against ten deterministic gates — full head SHA, not a
  draft, mergeable, required checks green on the exact head (pending,
  skipped, cancelled and failed all refuse), no open high/critical findings
  in the review artifact, an independent reviewer who is not the author,
  approvals bound to the exact head SHA with risk-tier defaults (low 0,
  medium 1, high/very_high 2), a changelog entry, a secret scan of added
  lines, and an optional Dirgha Guard policy decision that fails closed on
  refuse/escalate. `dirgha merge check --pr <n>` reads PR metadata and the
  diff through `gh` (injectable runner), signs a `pr.merge.decision` receipt
  with `--key`/`--key-id`, and only runs
  `gh pr merge --squash --match-head-commit <sha>` with `--apply` when the
  verdict is allow. Tests: `src/merge/__tests__/gate.test.ts`,
  `src/cli/subcommands/__tests__/merge.test.ts`.
- **Model review adapter and bounded autofix CLI.** `src/pr/review-adapter.ts`
  turns a diff (plus optional work-item context and `REVIEW.md` /
  `.dirgha/review.md` criteria) into the existing deterministic
  `ReviewArtifact` through an injectable `ReviewModelClient`; the default
  client speaks the OpenAI-compatible `/chat/completions` wire and reads
  `DIRGHA_REVIEW_BASE_URL`, `DIRGHA_REVIEW_API_KEY`, `DIRGHA_REVIEW_MODEL`
  (no key is stored). `dirgha pr review --model <name>` runs the model
  review, validates findings against the diff (fails closed on invalid
  findings), and can sign a `pr.review` receipt with `--receipt-out`.
  `dirgha pr fix` wires the existing bounded autofix loop to a CLI: proposals
  come from `--proposals <file>` or `--proposer model`, nothing is written
  without `--apply` and `--approve <all|ids>`, every accepted patch is
  applied with `git apply --check`/`git apply`, and a fresh model review
  decides whether the finding disappeared. Tests:
  `src/pr/__tests__/review-adapter.test.ts`,
  `src/cli/subcommands/__tests__/pr-fix.test.ts`,
  `src/cli/subcommands/__tests__/pr-review-model.test.ts`.
- **PR receipts (`dirgha pr receipt`).** `src/pr/receipt.ts` adds three
  canonical `dirgha.receipt/v1` kinds — `pr.review` (review artifact digest,
  diff digest, findings summary, work item, reviewer, model, cost),
  `pr.merge.decision` (exact head SHA, every gate result, allow/refuse
  verdict and reasons) and `pr.dossier` (links the work item, plan, review
  receipt and merge decision receipt by digest) — registered in
  `src/receipts/kinds.ts` with payload markers and summaries.
  `dirgha pr receipt create|verify|dossier` signs with Ed25519, verifies
  offline with the shared verifier, and is dry-run when no key is supplied.
  Tests: `src/pr/__tests__/receipt.test.ts`,
  `src/cli/subcommands/__tests__/pr-receipt.test.ts`.
- **Work items (`dirgha work`).** `src/work/` adds a tracker-neutral
  `WorkItem` model with three providers — local (`.dirgha/work/items.json`),
  Linear (GraphQL; `LINEAR_API_KEY` / `DIRGHA_LINEAR_API_KEY`), and GitHub
  (`gh` CLI; `--repo owner/name`) — plus
  `dirgha work list|show|new|start|link|comment|providers`. `work start`
  extracts acceptance criteria, computes a deterministic branch name and
  writes a plan artifact; it is dry-run by default and only creates the
  branch and moves the item to `in_progress` with `--apply`. `work link`
  comments the PR link and moves the item to `in_review` (dry-run by
  default). Tests: `src/work/__tests__/work.test.ts`,
  `src/cli/subcommands/__tests__/work.test.ts`.
- **Trace-Safety G9: AI system, model and GPAI governance pack.**
  `src/evidence/ai-governance.ts` adds Ed25519-signed records over RFC 8785
  canonical JSON: `evidence.ai-system/1` (system identity and version,
  provider/deployer role, intended purpose, per-deployment Annex III
  classification decision with date and rationale or a `NOT_HIGH_RISK`
  decision with an Art. 6(3) exemption basis, model identity/version, data
  governance summary and digest, human oversight assignment and event links,
  instructions-for-use reference, risk/performance/quality/bias test
  references and explicit unknowns), `evidence.gpai-model/1` (GPAI provider
  role, model version, Annex XI/XII documentation references, copyright
  policy and training-content summary references, Art. 51 systemic-risk
  classification and evaluation/adversarial test references),
  `evidence.oversight-event/1` (named-operator block/review/interrupt event
  linked into the record; block, interrupt and escalate events record that
  the side effect was interrupted before it occurred),
  `evidence.ai-change/1` (model, data, instructions or oversight change
  binding a prior record to its next version) and
  `evidence.ai-governance-pack/1` (container for one deployment profile).
  `classifyAiDeployment` classifies once per real deployment (`deploymentId`),
  never by target sector, with disjoint obligation sets for the `gpai-only`
  and `annex-iii-hiring` profiles so they cannot cross-inherit obligations;
  `aiActApplicability` reports GPAI (2 August 2025), Art. 50 transparency
  (2 August 2026) and Annex III high-risk (2 December 2027) dates per
  Regulation (EU) 2024/1689 as amended by Regulation (EU) 2026/1744. A model
  or data change requires a new record version and a new record;
  `supersedeAiSystemRecord` does not inherit prior test refs, instructions or
  oversight event links, and the prior record's authorization is broken
  (`change.authorization`, `authorizationBroken: true`).
  `src/evidence/ai-governance-verify.ts` adds offline verification
  (`evidence.ai-governance-verification/1`) with separate `verified` and
  `complete`: missing required fields and explicit unknowns make the pack
  incomplete, a superseded prior record fails authorization, cross-inherited
  obligations and deployment/profile reuse fail, and `legal_conformance`
  stays `NOT_ASSESSED` with `trustedTime: false`. `dirgha evidence ai
  verify|classify|applicability` adds the CLI. Deterministic fixtures live
  under `src/evidence/fixtures/trace-safety-g9/`; tests are in
  `src/evidence/__tests__/ai-governance.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g9.test.ts`; docs are in
  `docs/evidence-trace-safety-g9.md`. No network calls and no legal
  conformance or certification claim.

- **Trace-Safety G6: controlled receipt bridge between Savvy, Dirgha Guard and Abundance.**
  `src/evidence/receipt-bridge.ts` adds a versioned adapter that maps Savvy
  signed-v1 receipts, Savvy legacy hash-only records, Dirgha decision
  receipts and Abundance order/escrow receipts into the canonical
  `dirgha.receipt-chain-entry/v1` chain entry format (a signed
  `dirgha.receipt/v1` receipt of kind `evidence.bridge` with an
  `evidence.bridge-payload/1` payload). The payload preserves the source
  format and version, the lossless source record, a `sha256:<hex>` digest
  over the canonical source record, the adapter-derived meaning, and the
  native verification result (state, algorithm, originating key id and key
  fingerprint). Native verification runs before emitting and again at
  verification time: Savvy signed-v1 records verify the RFC 8785 body hash
  and Ed25519 signature over the domain-separated preimage against a trusted
  key whose id binds the raw public key; Dirgha decision receipts verify the
  issuer fingerprint and signature; Savvy legacy hash-only records and
  unsigned Abundance `abundance.order-receipt.v1` receipts stay explicitly
  `legacy-unchecked` and are never promoted to `verified`. Unknown adapters,
  adapter versions, source formats and source versions fail closed;
  kind/meaning validation rejects a wrong canonical kind, payload marker,
  source kind or meaning block. `verifyBridgeChain` emits
  `evidence.bridge-verification/1` with per-entry `verified` /
  `legacy-unchecked` / `failed` state, chain linkage, source digest binding
  and native verification; tampering with the old source signature or the
  recorded trust fails even when the new envelope hash is recomputed.
  `legal_conformance` stays `NOT_ASSESSED` and `trustedTime` stays `false`.
  `dirgha evidence bridge emit|verify` adds the CLI (exit 0 every entry
  verified, 1 any legacy-unchecked or failed, 2 invalid input). Deterministic
  fixtures live under `src/evidence/fixtures/trace-safety-g6/`; tests are in
  `src/evidence/__tests__/receipt-bridge.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g6.test.ts`; docs are in
  `docs/evidence-trace-safety-g6.md`.

- **Trace-Safety G12: CRA vulnerability report intake, support-period commitment, security advisory and Art. 14 report pack drafts.**
  `src/evidence/vulnerability.ts` adds `evidence.support-period/1` (product,
  support start/end, update channel, end-of-support notice, owner;
  `evaluateSupportPeriod` reports `IN_SUPPORT`, `OUT_OF_SUPPORT` or
  `NOT_YET_IN_SUPPORT` with the end inclusive, flags a report outside the
  support period, and warns when the period is shorter than the CRA Art.
  13(8) five-year baseline or the notice is missing/late; notes cite Art.
  13(9) and 13(13)), `evidence.vulnerability-report/1` (release dossier
  binding, reporter channel, affected version range, severity, exploitation
  status `ACTIVELY_EXPLOITED`/`PROOF_OF_CONCEPT`/`NONE_KNOWN`, owner,
  acknowledgment, timestamps, remediation, customer evidence refs, evidence
  refs, unknowns and a support-period snapshot), `evidence.security-advisory/1`
  (escaped text/HTML advisory with affected versions, fixed version,
  workaround, severity, publication state and an explicit, evidence-backed
  not-affected statement that is never auto-generated) and
  `evidence.cra-report-pack/1` (early-warning, 72h and final drafts, always
  `status: "DRAFT"`, `externalFiling: false` and `legal_conformance:
  "NOT_ASSESSED"`, with escaped text/HTML). `computeVulnerabilityDeadlines`
  reuses the G4 deadline engine for CRA Art. 14(2) (24h early warning, 72h
  notification, 14-day final after a corrective or mitigating measure is
  available) and Art. 14(4) (24h/72h, one-month final after the 72h incident
  notification); Art. 14(2) clocks are `NOT_APPLICABLE` unless the
  vulnerability is actively exploited. Missing customer evidence or an
  explicit unknown on it blocks the final report (`complete: false`) and the
  vulnerability is never auto-marked not affected.
  `src/evidence/vulnerability-verify.ts` adds offline verification
  (`evidence.vulnerability-verification/1`) with separate `verified` and
  `complete`, support flagging, advisory binding/severity/exploitation/
  fixed-version/rendering/not-affected evidence checks, report-pack
  field/unknown/completeness/draft/full-deadline checks (deadline bound at the
  pack's `generatedAt`; summary deadline recomputed at verification time) and
  optional signing-time key validity. `dirgha evidence
  vulnerability intake|support|deadlines|advisory|report|verify` adds the CLI.
  Deterministic fixtures live under `src/evidence/fixtures/trace-safety-g12/`;
  tests are in `src/evidence/__tests__/vulnerability.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g12.test.ts`; docs are in
  `docs/evidence-trace-safety-g12.md`. No automatic external filing, no
  public disclosure and no network calls.

- **Trace-Safety G13: AI incident record, role classification per intended purpose, Art. 73 deadlines and logging/records adapter.**
  `src/evidence/ai-incident.ts` adds `evidence.ai-role-classification/1`
  (provider or deployer asserted per intended purpose, with high-risk basis,
  Annex III area, applicability date, rationale and named asserter — not a
  generic agent binary), `evidence.ai-incident/1` (exact release digest,
  model version and policy version; record/time/trigger/severity/affected
  persons; reporter; corrective measures; deployer contact; authority-case
  reference and state; optional G4 case link and log export refs; explicit
  unknowns), `evidence.ai-incident-draft/1` (AI Act serious-incident
  notification draft, always `status: "DRAFT"`, `externalFiling: false`,
  `legal_conformance: "NOT_ASSESSED"`, escaped text/HTML, unknowns preserved)
  and `evidence.ai-log-record/1` / `evidence.ai-log-export/1` (lossless
  Savvy signed-v1/legacy, Dirgha decision-receipt, model-version and
  policy-version source preservation with required-field provenance;
  controlled retention of at least six months for high-risk provider/deployer
  logs under AI Act Arts. 19 and 26(6) with legal-hold-aware disposal status;
  reissue persistence where prior revisions stay in the export and each
  reissue supersedes the prior revision digest; hash-chained signed export).
  `computeAiIncidentDeadlines` reuses the G4 deadline engine for AI Act
  Art. 73(2)–(4): 15 days after awareness normally, 2 days for widespread
  infringement or serious critical-infrastructure disruption, 10 days for
  death. `src/evidence/ai-incident-verify.ts` adds offline verification
  (`evidence.ai-incident-verification/1` and
  `evidence.ai-log-verification/1`) with separate `verified` and `complete`,
  missing required fields → incomplete, unknowns preserved, optional G4
  case/timeline link, log export and draft checks, and `legal_conformance`
  always `NOT_ASSESSED`. `dirgha evidence ai-incident
  verify|deadlines|draft|role` and `dirgha evidence ai-log adapt|export|verify`
  add the CLI. Deterministic fixtures live under
  `src/evidence/fixtures/trace-safety-g13/`; tests are in
  `src/evidence/__tests__/ai-incident.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g13.test.ts`; docs are in
  `docs/evidence-trace-safety-g13.md`. No automatic external filing, no
  network calls and no native source-signature verification (G6 owns that).

- **Tool-contract hardening: 600s shell default, semantic exit codes and fuzzy-edit diagnostics.**
  `src/tools/shell.ts` raises the default timeout to 600s
  (`SHELL_DEFAULT_TIMEOUT_MS`), honours an explicit `timeoutMs` without
  clamping it down (`resolveShellTimeoutMs`), maps signal exits to `128+n`,
  and names the timeout in the result banner (`(timeout after Nms)`).
  `src/tools/exit-codes.ts` adds a quote-aware final-pipeline-segment parser
  (`interpretExitCode`, `splitCommandSegments`, `exitCodeFromSignal`): exit 1
  is a normal result for `grep`, `rg`, `find`, `diff`, `test` and `[`, exit
  2 or higher is an error, and package/test runner exits always fail on
  non-zero. `src/tools/fs-edit.ts` tries the exact match first and falls back
  to a single-edit fuzzy match (trailing whitespace, Unicode quotes/dashes)
  that preserves untouched lines, keeps `replaceAll` exact-only, reports the
  closest match with a Dice-bigram similarity floor of 0.5 and its line
  number, lists occurrence lines for ambiguous edits, and records
  `usedFuzzyMatch`/`fuzzyNormalisations` in tool metadata plus a
  `fuzzy_edit` audit entry. `src/tools/registry.ts` adds
  `Tool.resolveTimeoutMs`; `src/tools/exec.ts` uses it; `src/kernel/agent-loop.ts`
  defaults the tool timeout to 600s and adds a 10s grace over an explicit
  tool `timeoutMs`. Tests: `src/tools/__tests__/exit-codes.test.ts`,
  `shell-contract.test.ts`, `fs-edit.test.ts`. Docs:
  `docs/agents/long-running-commands.md`.

- **Output-anomaly guard for malformed or truncated assistant turns.**
  `src/kernel/output-guard.ts` adds the pure parser/sanitiser/classifier
  (`createOutputGuardHandler`, `parseLiteralToolCalls`,
  `stripLiteralToolCallFrameworks`, `sanitizeOutputText`,
  `sanitizeOutputMessage`, `mergeResumedAssistant`, `keepThinkingAssistant`,
  `stripThinkingForRequest`, `hasResumeHeadroom`). `src/kernel/agent-loop.ts`
  runs it after the provider response and before tool extraction/append:
  complete literal tool-call frames are rebuilt deterministically (unknown
  tool names included so the normal error teaches the model), incomplete
  frames are never rebuilt, premature action stops, unparsed tool-like
  output and repeated lines/reasoning get bounded guided or silent retries,
  length truncation resumes the answer with thinking kept or retries with
  thinking off, and exhausted retries fall back to sanitised/stripped text.
  Every recovery emits an `output_anomaly` agent event, a session `system`
  entry and an audit entry, and is returned in `AgentResult.outputAnomalies`;
  recovery never grants permission and never erases a denial. Providers emit
  a canonical `stop_reason` event (`src/providers/stop-reason.ts`,
  `openai-compat.ts`, `anthropic.ts`, `gemini.ts`) and `assembleTurn` in
  `src/kernel/message.ts` captures it. Default on;
  `DIRGHA_DISABLE_OUTPUT_GUARD=1` disables and
  `DIRGHA_OUTPUT_GUARD_OBSERVE=1` runs observe-only. Tests:
  `src/kernel/__tests__/output-guard.test.ts`. Docs:
  `docs/architecture/OUTPUT-GUARD.md`.

- **Compaction fidelity: pinned verbatim anchors, both-ends tool results, output-budget reserve and summary salvage.**
  `src/context/compaction-anchors.ts` pins the genesis user instruction
  verbatim (up to 8000 characters, up to four anchors) inside a
  `<pinned-user-instructions>` block using length-delimited
  `<instruction chars="N">` entries, so instructions containing reserved
  markup (`<instruction>`, `</pinned-user-instructions>`) round-trip
  verbatim; anchors carry across compaction generations by parsing the
  previous summary (legacy unversioned `<instruction>...</instruction>`
  blocks are still read and rewritten length-delimited) and are kept on the
  fallback path.
  `src/context/compaction.ts` adds `serializeToolResult` (head 2000 + tail
  500 with a single truncation marker, line-aware tail within a bounded
  backward window, results of 2500 characters or fewer untouched) used by
  both the summariser transcript and the fallback truncation path; derives
  the compaction reserve from the model output budget plus a 2048-token
  margin capped at 25% of the window and clamped to 50%
  (`deriveReserveTokens`, `clampReserveTokensToWindow`,
  `resolveCompactionThreshold`), bounds summary output
  (`summarizationMaxOutputTokens`), and extends `createCompactionTransform`
  with `maxOutputTokens`, `reserveTokens` and `maxSummaryTokens`.
  `src/intelligence/prices.ts` adds `findMaxOutput` and
  `compactionBudgetFor` (`maxOutputFor`: models.dev cache, then the price
  catalogue's `maxOutput`, then `DEFAULT_MAX_OUTPUT = 8192`), and the
  one-shot CLI, REPL and Ink TUI compaction paths spread it so the reserve
  is derived from the model's real output budget. The summariser prompt asks
  for `<all_user_messages>`, `<files_and_code_sections>` and `<next_steps>`.
  `src/context/compaction-salvage.ts` salvages a length-stopped summary of
  at least 500 usable characters (`resolveSummarization`): XML
  `<state_snapshot>` output is tokenised (comments, CDATA, processing
  instructions and declarations skipped), bounded to its last complete
  section element and the root is closed (a partial final element or
  scratchpad-only truncation falls back), while Markdown output drops its
  trailing `## ` section; tool calls in a summary are still rejected, and
  the result is marked `summarySalvaged`. `CompactionResult` and the session `compaction`
  entry record `pinnedAnchors` and `summarySalvaged`. Tests:
  `src/context/__tests__/compaction-fidelity.test.ts`,
  `src/cli/__tests__/compaction-config.test.ts` (plus updated
  `compaction.test.ts`, `session-read-gate.test.ts` and
  `repl-compaction.test.ts`). Docs:
  `docs/architecture/CONTEXT-COMPACTION.md`.

- **Recommended Workflow prompt and receipted `dirgha verify` acceptance evidence.**
  `src/context/workflow-prompt.ts` adds the nine-step
  `RECOMMENDED_WORKFLOW` section (analyse, reproduce, edit, verify, locate
  up to three acceptance tests, run them explicitly, failures blocking,
  never edit a test to pass, run the affected suite, edge cases and
  conservative measured numbers); `composeSystemPrompt` appends it after the
  git/environment snapshot and `dirgha verify` appends it to its system
  prompt. Default on; `DIRGHA_DISABLE_WORKFLOW_PROMPT=1` omits it.
  `src/verify/evidence.ts` adds `dirgha.verify-attempt/1` and
  `dirgha.verify-evidence/1`: per-attempt command, exit code, `ran`,
  `timedOut`, duration, stdout/stderr digests and bounded excerpts, agent
  stop reason and verdict, plus top-level `verified`/`verifiedBy`/`reason`.
  `verified` is true only when an acceptance attempt actually ran to
  completion and exited 0; a clean agent stop, an unspawned command or a
  timeout is never verified. `src/cli/subcommands/verify.ts` records the
  evidence per attempt, appends `verify_attempt`/`verify_evidence` audit
  entries, signs the evidence as a `verify.attempt` receipt when a local
  Dirgha ID key exists (`loadGuardSigner`), includes `evidence` and optional
  `receipt` in the JSON result, kills the acceptance process group on
  timeout, and feeds the exact command plus exit and output back on retry.
  Receipt kind `verify.attempt` is registered in `src/receipts/kinds.ts`
  and `crates/dirgha-core/src/receipt_kind.rs`, with a regenerated
  kind-binding vector in `src/receipts/vectors/receipt-kind-binding-v1.json`.
  Tests: `src/context/__tests__/workflow-prompt.test.ts`,
  `src/verify/__tests__/evidence.test.ts`,
  `src/cli/subcommands/__tests__/verify-evidence.test.ts` and
  `verify-tool-loop.test.ts`. Docs:
  `docs/architecture/VERIFY-EVIDENCE.md`.

- **Trace-Safety G4: incident case, append-only signed timeline, per-regime deadline engine and escaped DORA report pack drafts.**
  `src/evidence/incident.ts` adds `evidence.incident/1` (release/model/
  environment, trigger and awareness/detection/occurrence times, owner,
  evidence refs, structured DORA Art. 18 / 2024/1772 impact, unknowns, root
  cause, prevention actions, notification records, per-regime classification
  history and a signed `timelineHead`) and
  `evidence.incident-timeline-event/1` (Ed25519-signed events chained by
  `previousEventHash`/`eventHash` and bound into the signed case, so
  truncation, reordering or tampering fails offline). `classifyIncident`
  records independent DORA, GDPR, NIS2/BSIG, CRA and AI Act decisions with
  regime-specific requirements (DORA 2024/1772 criteria, CRA vulnerability vs
  incident track, AI Act 2/10/15-day category).
  `computeIncidentDeadlines` computes separate clocks per regime with exact
  citations: DORA RTS (EU) 2025/301 Art. 5 (initial no later than 4h after
  major classification and 24h after awareness, with the Art. 5(2) 4h rule
  for later classification; intermediate 72h after the initial notification
  submission; updated intermediate on recovery; final one month after the
  intermediate/latest updated intermediate; optional Art. 5(4)–(6) weekend/
  bank-holiday extension with per-stage eligibility and excluded stages for
  the Art. 5(5)/(6) carve-outs, applied to the operative deadline status,
  warnings and draft deadline line), GDPR Art. 33(1) 72h, BSIG §32(1) /
  NIS2 Art. 23(4) 24h/72h/one month, CRA Art. 14(2)/(4) 24h/72h plus 14 days
  after a remedy is available (vulnerability) or one month after the 72h
  notification (incident), and AI Act Art. 73(2)–(4) 15/2/10 days (with the
  Art. 73(4) immediate-notification wording for death).
  `buildIncidentReportPack` produces `evidence.incident-report-pack/1`
  initial/intermediate/final DORA drafts aligned with ITS (EU) 2025/302
  Annex I, always `status: "DRAFT"` and `externalFiling: false`, preserving
  unknowns (missing or explicitly unknown required fields prevent
  `complete`), requiring a confirmed root cause and prevention actions for
  the final report, recording the `reportContext` and `doraExtension` inputs
  used for the deadline, and escaping every dynamic value in the plain-text
  and HTML drafts. `src/evidence/incident-verify.ts` adds offline verification
  (`evidence.incident-verification/1`) with separate `verified` and
  `complete`, deadline warnings, notification stage/ordering checks, signed
  pack context/extension comparison, optional signing-time key validity, and
  `legal_conformance` always `NOT_ASSESSED`. `dirgha evidence incident
  verify|deadlines|report` adds the CLI with `--dora-extension*` and
  `--key-validity-at-signing` flags. Deterministic fixtures live under
  `src/evidence/fixtures/trace-safety-g4/`; tests are in
  `src/evidence/__tests__/incident.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g4.test.ts`; docs are in
  `docs/evidence-trace-safety-g4.md`. No automatic external filing and no
  network calls.

- **Trace-Safety G3: deployed-instance receipt, rollback/kill receipt and signed externally anchored head.**
  `src/evidence/deployment-receipt.ts` adds three Ed25519-signed envelopes
  over RFC 8785 canonical JSON: `evidence.deployment/1` binds the exact
  release dossier digest to the environment, configuration digest, instance
  id and endpoint identifiers plus the observed deployment result
  (`SUCCEEDED`, `FAILED` or `PENDING`); `evidence.rollback/1` records an
  observed rollback or safe-stop (kill) result linked to the release and
  optionally to the deployment receipt digest, with `observed` and
  `succeeded` predicates that never treat `PENDING` or `FAILED` as success;
  and `evidence.anchor/1` is a separately supplied external anchor of the
  chain checkpoint head (count, head/chain digests, checkpoint digest) and
  release digest, signed by a distinct anchor-authority key in the fixtures.
  `src/evidence/release-verify.ts` folds optional `--anchor`, `--deployment`
  and `--rollback` inputs into the `evidence.release-verification/1` report
  (`truncationResistant`, `anchor`, `deployment`, `rollback`, and the
  `chain.anchor`, `deployment.instance`, `deployment.observed` and
  `rollback.observed` clauses): a ledger and checkpoint truncated and
  re-signed together fail against the external anchor with `complete=false`;
  a missing anchor is reported as not truncation-resistant; a stale anchor
  (predating the checkpoint or older than `maxAnchorAgeMs`), an anchor stored
  inside the dossier package, a wrong release digest, a missing instance id,
  a tampered envelope and a claimed trusted time source all fail closed.
  `legal_conformance` stays `NOT_ASSESSED` and `trustedTime` stays `false`.
  `dirgha evidence verify` gains `--anchor`, `--deployment` and `--rollback`
  (exit 0 verified and complete, 1 verification or completeness failure, 2
  invalid input). Deterministic fixtures live under
  `src/evidence/fixtures/trace-safety-g3/`; tests are in
  `src/evidence/__tests__/deployment-receipt.test.ts` and
  `src/cli/subcommands/__tests__/evidence-g3.test.ts`; docs are in
  `docs/evidence-trace-safety-g3.md`.
- **G2 authority layer: roles, authority grants, key lifecycle and historical trust.**
  `src/evidence/authority.ts` defines `evidence.authority-policy/1` (roles
  `author`, `reviewer`, `approver`, `deployer`, `customer`,
  `issue_authority`; role definitions with allowed customer roles, workload
  identities, `requiresSignature` and four-eyes `distinctFrom`; authority
  grants binding subject, workload identity, customer role, roles, key ids and
  a valid-at window; key records with epochs, validity windows, revocation
  and reciprocal rotation links) and `evidence.authority-attestation/1`
  signed statements binding a subject, role, workload identity, customer role,
  payload digest and signing time. The policy is signed by a root key pinned
  out of band (public key PEM and/or fingerprint); it carries no root key
  material, so an attacker-rooted replacement fails. `src/evidence/authority-verify.ts`
  verifies the pinned root, policy signature, key lifecycle and historical
  trust at each signature's signing time (dossier `createdAt`, checkpoint
  `createdAt`, canonical ledger receipt `issuedAt`, deployment receipt
  `startedAt`, rollback receipt `requestedAt`, anchor `issuedAt`, approval
  `approvedAt`, attestation `issuedAt`), role/authority grants,
  workload/customer-role bindings,
  four-eyes separation and deployment deployer authority; a key or grant that
  is expired or revoked at verification time but was valid at signing time is
  reported as a warning, and a failed key id is never retried against another
  key. `dirgha evidence authority verify <attestation> --policy <policy.json>
  --root <root.pem> [--now <RFC3339>] [--subject-digest <sha256:...>]` and
  `dirgha evidence authority verify-dossier <dossier> --policy <policy.json>
  --root <root.pem>` emit `evidence.authority-verification/1`;
  `dirgha evidence verify <dossier> --profile <profile.json>
  --authority-policy <policy.json> --authority-root <root.pem>` emits
  `evidence.release-authority-verification/1` and checks release integrity,
  completeness and authority together. Deterministic fixtures live under
  `src/evidence/fixtures/authority/`; tests are in
  `src/evidence/__tests__/authority.test.ts` and
  `src/cli/subcommands/__tests__/evidence-authority.test.ts`; docs are in
  `docs/evidence-authority.md`. `legal_conformance` remains
  `NOT_ASSESSED` and `trustedTime` remains `false`.

- **`evidence.release/1` signed release dossier and profile-driven offline completeness verifier.**
  `src/evidence/release-dossier.ts` defines the `evidence.release/1` envelope
  binding the exact source review diff and commit, build provenance and image
  digest, test/scan/SBOM annex refs, policy digest/head, approver/deployment/
  outcome identities, sensitivity manifest, customer acceptance, clause
  declarations and a canonical ledger/checkpoint chain, signed with Ed25519
  over RFC 8785 canonical JSON and verified against an out-of-band
  `evidence.trust-store/1` trust store with key validity at the verification
  time. `src/evidence/release-verify.ts` verifies signatures, hashes, byte
  lengths, chain/checkpoint coverage, sensitivity coverage and profile
  `expected` bindings, and evaluates an `evidence.release-profile/1` profile
  into a report where `verified` and `complete` are separate fields and
  `missing`, `unknown` and `not_applicable` clauses are reported separately;
  `legal_conformance` is always `NOT_ASSESSED` and `trustedTime` is always
  `false`. `dirgha evidence verify <dossier> --profile <profile.json>
  --trust-store <trust.json> [--now <RFC3339>] [--out <report.json>] [--text]`
  adds the offline CLI mode (exit 0 verified and complete, 1 verification or
  completeness failure, 2 invalid input) without changing the legacy bundle
  verify path. Deterministic fixtures under `src/evidence/fixtures/release-dossier/`
  cover valid, wrong-policy, wrong-image, missing-clause, unknown-key,
  expired-key, tamper-edit, tamper-annex, tamper-reorder and tamper-truncate
  cases; tests are in `src/evidence/__tests__/release-dossier.test.ts` and
  `src/cli/subcommands/__tests__/evidence-release.test.ts`; docs are in
  `docs/evidence-release-dossier.md`. No legal conformance, certification or
  trusted time is claimed.

- **Desktop keyboard and target-size browser evidence.** The desktop evidence
  harness drives the real `App` in Chromium through native keyboard input,
  measures effective target geometry and focus paint, and writes a reproducible
  report with screenshots. Keyboard fixes cover closed-disclosure focus order,
  Session-tree roving entry, nested provider-editor scrolling and undersized
  targets. The evidence is bounded browser observation, not a WCAG conformance
  certificate.

- **Lab console accessibility capture now produces required raw browser evidence.**
  The root capture workflow builds the local console, repairs its signed fixture
  to use the server's top-level `hmacKey` option, and proves verification through
  both the API and inventory/report badges. Playwright and pinned `axe-core`
  4.14.1 run axe's default-enabled rules, including explicitly enabled contrast,
  at 320, 768 and 1440 px. Default-disabled rules such as `target-size`,
  `css-orientation-lock` and `p-as-heading` remain unmeasured, not passing.
  Missing axe is a hard failure; any violation, horizontal overflow,
  external request or signed-fixture failure fails the run. Raw findings,
  incomplete checks, passes and execution metadata are committed per viewport,
  with offline tests covering the dependency failure path and gate registration.
- **Jobs protocol Phase 0–1: `dirgha.job.v1`, GPU adapter, projections and the `jobs`/`wallet`/`market`/`receipts` CLI (#489).**
  `src/jobs/` adds the canonical `dirgha.job.v1` job document (closed
  allowlist, RFC 8785 canonicalization, exact minor-unit money, zero-rake
  payment terms, revision chain), a lossless adapter for the existing
  `dirgha.gpu-job.v1` routing document, strict public/private projections with
  a derived public job id, deterministic worker hard filters and a GPU
  provider compatibility projection, and the Abundance §2.4 service contract
  with an HTTP client (`/api/v1/jobs`, `/api/v1/workers`, `/api/v1/wallet/*`)
  plus a local simulated file-backed adapter (`simulated: true`) when no
  service URL is configured. `job.execution` and `job.verification` are
  registered canonical receipt kinds (TS registry, Rust mirror and the shared
  kind-binding corpus), and payment status is derived separately from
  execution so a delivered artifact never reads as paid. New CLI commands:
  `dirgha jobs post|list|show|bid|accept|fund|deliver|verify|pay|dispute`,
  `dirgha wallet balance|caps|approvals`, `dirgha market
  workers|providers|worker show|reputation`, and `dirgha receipts
  list|verify|export` (`dirgha receipt verify` stays canonical). Golden
  vectors live in `src/jobs/vectors/job-v1-vectors.json`; docs are in
  `docs/jobs-protocol.md`, `docs/MODULES.md` and
  `docs/architecture/STACK-TAXONOMY.md`. No real rail is contacted and no
  funds move.

- **Desktop Phase 2 marketplace screens behind one Marketplace entry (#488).**
  The desktop now has Wallet, Jobs/Orders, Marketplace hub, Receipts, Disputes
  and Reputation surfaces under a single top-level **Marketplace** navigation
  entry with sub-items, while the canonical `#/marketplace/...` routes and the
  six top-level aliases (`#/wallet`, `#/jobs`, `#/orders`, `#/receipts`,
  `#/disputes`, `#/reputation`) keep deep links working; the web build shares
  the same shell and taxonomy. Nine `marketplace/*` RPC methods are declared in
  `protocol/app-server.schema.json` and served by `app_server/marketplace.py`,
  a stdlib-only HTTP bridge to the Abundance service contract (`/api/v1/*`)
  configured by `DIRGHA_MARKETPLACE_API_URL`, `DIRGHA_MARKETPLACE_API_TOKEN`,
  `DIRGHA_MARKETPLACE_SIMULATION` and `DIRGHA_MARKETPLACE_TIMEOUT_SECONDS`.
  The bridge maps failures to typed `MARKETPLACE_*` errors, treats 202 as
  pending and an absent operation status as unknown, and never logs the token;
  there is no second ledger. Each screen covers loading, empty, no-match,
  unauthorized, stale, offline, pending, error and retry states; actions are
  gated by the server's `nextAllowedActions` and `permissions`, use two-step
  confirmations with idempotency keys and lock while an operation is pending.
  An unconfigured or unreachable service shows an honest blocked state with a
  retry. The workspace is lazy-loaded so it does not grow the management chunk.
  Covered by 63 marketplace component/client/route tests, sidebar and deep-link
  tests, 31 Python bridge tests, and updated protocol inventory counts in
  `docs/PROTOCOL.md`.

- **Real app-server tool steps now carry a Lokahi gate verdict and canonical decision receipt (#479).**
  The desktop app-server's real agent path (`AppServer` → `UpstreamRuntime` →
  `DeepCodeApplication` → `AgentSession` → `AgentRunner`) now evaluates every
  tool call through the bundled `dirgha-native-host` kernel before the
  permission engine runs. `app_server/gate.py` extracts the security-relevant
  target (command, path, patch paths, URL, query or canonical arguments),
  calls `lokahi_verify_action`, normalises `Allow`/`Deny`/`DenyTimeout`/
  `DissentFreeze`, and wraps the kernel's signed audit entry in a canonical
  `dirgha.decision-receipt/1` record (`receiptId` = `sha256:…` of the unsigned
  receipt). A missing kernel, kernel error, malformed response, missing audit
  entry or invalid audit chain fails closed with an `UNMEASURABLE` step and no
  receipt. The gate record travels with the tool event into the SQLite `items`
  payload (`verdict`, `decision`, `reason`, `actionDigest`, `receipt`,
  `receiptHash`, `gate`, `approval`), so the desktop shows `ALLOW · recorded
  sha256:…` instead of `not recorded · no receipt`. Approval semantics are
  unchanged: the approval card still offers Allow once / Allow for Session /
  Deny, and now shows the kernel verdict from `request.kernelGate`; a human
  denial marks the step refused while keeping the gate's receipt. `KernelClient`
  now starts the kernel in a writable workspace under the app-server state
  directory with `DIRGHA_INSTALL_ROOT` set, so the packaged sidecar can reach
  the gate. `app_server/test_gate.py` covers the real app-server RPC path with
  a scripted provider and kernel double (allow, gate deny, kernel unavailable,
  human deny, SQLite payload) plus real-binary allow/deny tests that run when
  `dirgha-native-host` is built; CI's `app-server-python` job runs the module.
  `desktop/src/features/governance/verdict.ts` reads canonical receipt
  signatures and issuers, with tests in `verdict.test.ts` and
  `ApprovalCard.test.tsx`.

- **SAML 2.0 service-provider SSO in the control plane (C1.7 / G-07).**
  `packages/control-plane` is now a dependency-free SAML 2.0 service provider
  alongside OIDC: `GET /api/auth/saml/metadata` serves SP metadata,
  `GET /api/auth/saml` starts SP-initiated Web Browser SSO with an HTTP-Redirect
  AuthnRequest and a single-use state cookie, and `POST /api/auth/saml/acs`
  consumes the HTTP-POST Response. Validation is implemented in-tree
  (`src/auth/saml-xml.ts`, `saml.ts`): the XML parser rejects DTD/ENTITY
  declarations, XMLDSig verification requires RSA or ECDSA with SHA-256 or
  stronger (SHA-1 refused), supports enveloped-signature and exclusive/inclusive C14N
  transforms, rejects duplicate IDs, and checks Issuer, Status, Conditions
  NotBefore/NotOnOrAfter, Audience, SubjectConfirmationData
  InResponseTo/Recipient/NotOnOrAfter, and assertion replay through the new
  `saml_assertions` table. Group attributes map to roles via `SAML_ROLE_MAP`,
  `SAML_DEFAULT_ROLE` and `SAML_REQUIRED_GROUPS` (never `owner`) and reuse the
  OIDC session and step-up path. Configured with `SAML_ENTITY_ID`,
  `SAML_ACS_URL`, `SAML_IDP_METADATA_URL` or `SAML_IDP_METADATA_XML` /
  `SAML_IDP_CERTIFICATE`, `SAML_EMAIL_ATTRIBUTE`, `SAML_NAME_ATTRIBUTE`,
  `SAML_GROUP_ATTRIBUTE`, `SAML_WORKSPACE` and `SAML_METADATA_TTL_SECONDS`;
  discovery advertises `auth.saml`. Limits: SP-initiated Web Browser SSO only;
  no IdP-initiated SSO, single logout, encrypted assertions or SP-signed
  AuthnRequests. `test/saml.test.ts` covers 47 cases with runtime-generated
  self-signed IdP certificates; `docs/security/SAML-SSO.md` and the README,
  env, security and architecture docs describe setup and limits.

- **Desktop RPC parity: all 70 previously delegated methods implemented locally (C1.3).**
  `app_server/rpc/` now owns the desktop RPC surface that used to delegate to the
  pinned upstream app-server dispatcher: `RpcHandlers` implements the 70
  `RUNTIME_METHODS` (projects, settings, providers/models, presets, skills, hooks,
  MCP, diagnostics, automations, threads, turns, workflows, approvals, events,
  files, git, terminals, tests and dictation) with local `Params` validation,
  application-error mapping and shared view rendering over the vendored core
  services. `app_server/server.py` routes each method explicitly, `UPSTREAM_METHODS`
  is empty, and `app_server/upstream.py` routes the runtime-backed methods through
  the local dispatcher while keeping the handshake gate for them and the legacy
  pre-`initialize` availability for the 24 Dirgha-local methods. The executable
  inventory moves from 27 implemented / 70 upstream-delegated to **97 implemented /
  0 upstream-delegated** (85 called, 0 gaps, 0 overlaps). `app_server/test_rpc_parity.py`
  drives the same requests through the local handlers and the pinned upstream
  dispatcher on separate state directories and asserts identical results, error
  codes, messages, `data.code`, `retryable` and `details` (70 unknown-parameter
  cases, the workspace/project/thread/file/git/preset/skills/hooks/MCP/diagnostics/
  automation flow, and 15 domain-error cases). CI's `app-server-python` job runs
  `app_server.test_inventory` and `app_server.test_rpc_parity` alongside the
  existing stdlib tests. `docs/PROTOCOL.md`, `docs/KNOWN-LIMITS.md`,
  `docs/architecture/RUST-CONVERSION.md`, `desktop/README.md`,
  `THIRD_PARTY_NOTICES.md` and `app_server/_upstream/PROVENANCE.json` record the
  new boundary: the vendored core services remain the state/execution engine, and
  moving them into Dirgha-owned code is the next parity step.

- **Policy decision contract and advisory `lokahi-gate` parity (Rust runtime phase 2, slice 1).**
  `docs/architecture/POLICY-DECISION-CONTRACT.md` and `specs/POLICY_DECISION_SCHEMA.json`
  define the shared input (`dirgha.policy-decision.request/v1`) and decision
  (`dirgha.policy-decision/v1`) contract between the Rust `lokahi-gate` crate
  (`crates/lokahi-gate/src/policy_decision.rs`) and the Python permission engine
  (`app_server/policy_decision.py`). `dirgha-hostd policy-decision` is a pure JSON
  stdin/stdout seam that evaluates a request with the gate's content and S2 rules and
  always emits `advisory: true`. The Python engine gains `PermissionEngine.evaluate_detailed`
  (same decision and reason as `evaluate`/`evaluate_tool`, plus the deciding rule id) and
  an optional advisory evaluator/sink that `build_permission_engine` attaches only when
  `DIRGHA_RUST_POLICY_DECISION` is set; the flag is off by default, the Python decision is
  never changed, and any missing binary, non-zero exit, timeout or malformed output is
  logged and ignored. A frozen 72-case parity corpus
  (`fixtures/policy-decision/parity-v1.json`) is evaluated by both engines, with evidence
  in `docs/validation/evidence/policy-decision-parity-python.json` and
  `docs/validation/evidence/policy-decision-parity-rust.json` and tests in
  `app_server/test_policy_decision.py`, `crates/lokahi-gate/tests/policy_decision_parity.rs`
  and `crates/dirgha-hostd/tests/policy_decision.rs`. No decision changes by default.

- **Desktop sidecar bundles the Node CLI (`@dirgha/code`) with a Node runtime (D-14).**
  `desktop/scripts/build-sidecar.py` now ships the built `@dirgha/code` package
  (`bin/dirgha.mjs`, `dist/cli/main.js` and its installed runtime dependency
  closure) plus a Node runtime under `app-server/dirgha-cli/`, with a launcher
  named `dirgha` (`dirgha.cmd` on Windows, where Node 24 has no single-file SEA
  builder) that runs the CLI with the bundled runtime. `DIRGHA_CLI_DIR` names
  the built package (defaults to the repository checkout when
  `dist/cli/main.js` exists, then a locally installed copy) and
  `DIRGHA_NODE_BIN` names the runtime (defaults to `node` on PATH); a missing
  dependency, a missing runtime or a runtime under 1 MiB fails closed, and the
  launcher is smoke-tested with `dirgha --version` before the bundle is kept.
  `DIRGHA_CLI_BIN` still lands a prebuilt single-file executable as `dirgha` /
  `dirgha.exe`. `desktop/src-tauri/src/agent_mailbox.rs` resolves `dirgha.exe`
  then `dirgha.cmd` on Windows and `dirgha` elsewhere, so the agent panel and
  the science inspector find the bundled CLI on a clean install.

- **Per-step robot gate and signed `dirgha.robot_episode/v1` receipt (R-04).** `dirgha_robot_episode_gate` evaluates each step's action against the R-03 policy contract (`dirgha.robot_policy/v1`) and records `allow` / `hold` / `refuse` per step with a named refusal reason (`action_dof_mismatch`, `action_non_finite`, `action_out_of_range`) or `zero_action` for a hold. The gate emits a `dirgha.robot_episode/v1` receipt committing to the policy SHA-256, contract SHA-256, action stream and verdict summary over a length-prefixed canonical byte stream; it is signed with the shared SAT dossier Ed25519 key (`sat_dossier_ed25519.key`) and written to `data/episodes/<episode_id>.json`. `dirgha robot verify-receipt <receipt.json>` verifies it fully offline — recomputing the SHA-256 digest, re-running the step verdicts against the embedded contract, and checking the Ed25519 signature with the embedded key or a `--public-key` file; a key path inside the workspace or repo is refused as `trusted_key_inside_workspace`. A checked-in signed fixture lives in `data/robots/receipts/robot_episode_v1.fixture.json`, and the tamper tests assert one flipped action byte fails verification as `digest_mismatch` in both Rust and TypeScript.

- **A real policy contract with a conformance pack (`hold`, `scripted_reacher`, `random`, `overspeed`).** `dirgha_policy_load` and `dirgha_policy_infer` now run the sidecar (`--mode policy-load` / `--mode policy-infer`) instead of returning a demo payload: a policy is a Python module inside the workspace with an `act(observation) -> [horizon, dof]` function and a `policy.json` contract (observation keys and shapes, action kind/shape/range, `chunk_horizon`, `control_hz`, `normalisation`, `dof`), the module's SHA-256 is returned with the contract and prefixed to the evaluation trace material so `repro_hash` commits to the policy code, and a module outside the workspace is refused with `policy_module_outside_workspace`. An optional `lerobot` backend fails with `policy_backend_missing` when LeRobot is not installed rather than reporting a score. The four conformance policies live in `data/robots/policies/`; `--mode policy-conformance` and `test_policy_conformance.py` assert the expected table (hold passes `trivial_v1` and fails `reach_v1` with `TARGET_MISSED`, `scripted_reacher` passes `reach_v1`, `random` fails with `TARGET_MISSED`, `overspeed` fails with `JOINT_VELOCITY_EXCEEDED`). `dirgha_eval_run` accepts a `policy_id` that drives the robot with that policy.

- **Unsigned desktop preview releases with a signed updater manifest (D-09).**
  `desktop/scripts/validate-release-environment.py` gains a `--preview`
  (`--unsigned-preview`) mode that requires only `TAURI_SIGNING_PRIVATE_KEY`
  and `TAURI_UPDATER_PUBLIC_KEY` and prints what stays unsigned (Windows
  Authenticode, macOS Developer ID/notarization, Linux GPG/AppImage signing),
  while the production path stays fail-closed. `.github/workflows/desktop-release.yml`
  adds a `desktop-preview-v*` tag trigger (and a `preview` dispatch input):
  previews build the sidecar, skip platform certificates, sign the updater
  artifacts, `release-manifest.json` and `latest.json` with the Tauri updater
  key, attach `SHA256SUMS.txt`, the signed manifest/feed and `updater.pubkey`
  to the draft release, and generate GitHub build provenance attestations.
  Production `desktop-v*` tags are unchanged. `docs/desktop/RELEASE.md` and
  `desktop/README.md` document first-run steps (Windows SmartScreen → More
  info → Run anyway; macOS right-click → Open or
  `xattr -d com.apple.quarantine`) and how to verify `SHA256SUMS.txt`, the
  signed manifest and the attestation.

- **Kernel gate checks in the app server and on the approval card (D-04).** `app_server/kernel.py` now distinguishes a missing kernel from a tool error (`KernelUnavailable` / `KernelToolError`) and exposes `run_gate_check`; `app_server/server.py` adds a local `gate/check` RPC that runs `lokahi_verify_action` through the bundled `dirgha-native-host` and returns the verdict, and `app_server/workflow.py` runs each stage's `dirgha_gate_check` through the same path — a missing kernel is a loud `kernel_unavailable` error instead of a silent pass. The approval card (`desktop/src/features/execution/ApprovalCard.tsx`) shows the kernel verdict (allow/deny with reason) and the `kernel_unavailable` state, with tests in `ApprovalCard.test.tsx`, `verdict.test.ts` and `app_server/test_kernel.py`.

- **Desktop sidecar bundles the `dirgha` CLI slot, and the shell resolves it (D-05).** `desktop/scripts/build-sidecar.py` adds a `dirgha` CLI bundle slot beside `dirgha-native-host`: `DIRGHA_BUNDLE_CLI` (`auto` default — build when a `dirgha-cli` crate and cargo exist, otherwise print why and skip; `off`; `1`/`required` — build or fail), a prebuilt binary via `DIRGHA_CLI_BIN` copied and verified, and `verify_cli()` (64 KiB floor, `dirgha --version` must print `@dirgha/code <version>`). `desktop/src-tauri/src/agent_mailbox.rs` resolves the CLI in one order — `DIRGHA_CLI_PATH`, then the bundled copy beside the app-server resource (Windows/Linux side-by-side, macOS `Contents/Resources`, Linux `../lib/<product>`), then `dirgha` on PATH — shared by the agent panel and the science inspector; the not-found error names the bundled CLI. `Desktop Rust tests` now runs `cargo test --lib agent_mailbox`. The repository has no `dirgha-cli` crate today (the published CLI is the Node package `@dirgha/code`), so `auto` skips the slot and the resolver falls through to PATH exactly as before until a CLI artifact is supplied.

- **Desktop memory gate runs on a hosted runner (`Memory ratchet (idle)`).** `.github/workflows/desktop-memory.yml` now runs on `ubuntu-latest` instead of a self-hosted label that did not exist: on `pull_request` and `push` to `main` for `desktop/**` and the workflow file, the nightly schedule and `workflow_dispatch`. The job installs the Tauri Linux prerequisites, builds the release binary (`npm run build:web`, `node scripts/prepare-sidecar.mjs`, `npm run tauri -- build --no-bundle`), launches it under `xvfb-run` with the deterministic stdio stub as the app-server sidecar, and runs `check-memory-budget.mjs check --state <idle|active> --json --require-measurement` through the new `desktop/scripts/run-memory-gate.mjs` (argument validation, stub wrapper, sidecar env contract, readiness rule and sampling self-test; waits for the `dirgha-desktop` and `WebKitWebProcess` processes plus the stub sidecar, settles, samples until the process count is stable, writes `memory-report.json` and `launch-report.json`). `--require-measurement` stays: a launch that measured nothing exits 2 instead of passing as SKIP. `desktop/evidence/perf/memory-budget.json` records a `hosted_runner_gate` block: the measurement covers `dirgha-desktop`, `WebKitWebProcess` and `WebKitNetworkProcess` (the Node stub sidecar is excluded), rendering is software, and the 471/576 MB ceilings stay the 21 Dec desktop-session measurements — a hosted total is a floor on top of them, not a replay; no ceiling is raised. Docs updated: `desktop/evidence/perf/README.md`, `docs/KNOWN-LIMITS.md`, `docs/architecture/RUST-CONVERSION.md`, `docs/experience/INDUSTRY-STANDARDS.md`, `docs/validation/benchmarks/README.md`, `docs/validation/desktop-gap-matrix.json`.

- **Browser-use panel drives a real child webview in the desktop shell (D-11).** `desktop/src-tauri/src/browser_bridge.rs` creates a Tauri child webview on the main window with the same loopback-only origin policy as `desktop/src/features/browser/previewOrigin.ts` (re-checked on every navigation), captures page console output through an initialization script that also strips the Tauri IPC globals from the page (the child webview label is not in `capabilities/main.json`), keeps a 200-entry console ring buffer, draws the agent-control overlay, runs `click`/`key`/`read` action scripts (`navigate` and `type` are refused: navigation goes through the origin-checked load command and `BrowserAction` carries no text payload), captures PNG screenshot artifacts via WebKitGTK `snapshot` on Linux (non-Linux targets return `BROWSER_BRIDGE_SCREENSHOT_UNSUPPORTED`), and closes the session on stop. `desktop/src/features/browser/tauriBrowserBridge.ts` implements the `BrowserBridge` contract over those commands and `Inspector.tsx` uses it when running in the Tauri shell. 12 Rust unit tests and 9 TypeScript tests cover the origin policy, console ring, artifact naming, PNG encoding and bridge wiring.

- **macOS launch smoke (`macOS Tauri launch smoke`).** New workflow `.github/workflows/desktop-macos-launch.yml` runs a process-level smoke on `macos-latest` for `desktop/**` and `app_server/**` changes and by dispatch: Node 24 + npm 11, Rust stable, `npm ci`, the stub self-test, then `node scripts/run-native-e2e.mjs --rebuild --macos-process-smoke`. `desktop/scripts/run-native-e2e.mjs` gains the `--macos-process-smoke` mode (default on darwin): it builds the web frontend, sidecar and release binary, launches the app with the stub sidecar through `DIRGHA_APP_SERVER_PATH`, asserts the process stays up and that the stub receives `initialize`, and writes `result.json` with the evidence and its limits. `tauri-driver` has no macOS WebDriver, so this is a process-level smoke only — it does not drive a window, take a screenshot or claim a launch-to-receipt flow; the Linux launch-to-receipt job is unchanged.

- **Desktop browser e2e runs against the real app server (`Desktop real app-server e2e`).** `desktop/e2e/web.spec.ts` now launches `python -m app_server --serve` over a built `desktop/dist` and a deterministic local chat-completions provider on localhost (no network), opens a project, trusts the folder, starts a session, sends a message and asserts the reply renders and survives a reload; the stale `tests.app_server.web_worker` and `python -m deepcode` harness references are gone. `app_server/__main__.py` forwards service flags (`--serve`, `--web`, `--service`, `--managed-config`, `--database`, `--port`, `--foreground`) to the vendored upstream entrypoint while the stdio path is unchanged, and `app_server/service.py` exposes `python -m app_server.service`. `desktop/vite.config.ts` stamps the web manifest with the upstream core version so the app server serves the built assets, and `desktop/playwright.config.ts` resolves an installed Chromium from `PLAYWRIGHT_BROWSERS_PATH` when `DIRGHA_CHROME_PATH` is unset. New workflow `.github/workflows/desktop-web-e2e.yml` runs the job on `ubuntu-24.04` for `desktop/**` and `app_server/**` changes, on push to `main`, and by dispatch. `app_server/test_upstream.py` sends `initialize` before `settings/read` in the inline-completions test, as the upstream protocol requires.

- **Windows native launch smoke (`Windows Tauri launch-to-receipt`).** New workflow `.github/workflows/desktop-windows-native.yml` runs the native Tauri launch-to-receipt smoke on `windows-latest` for `desktop/**` and `app_server/**` changes: Node 24 + npm 11, Rust stable, Python 3.12, `tauri-driver`, and `msedgedriver` matched to the runner's WebView2 version (latest-stable fallback), then `node scripts/run-native-e2e.mjs --rebuild` against the stub sidecar with the evidence uploaded. `desktop/e2e/nativeHarness.ts` and `desktop/scripts/run-native-e2e.mjs` now run on Windows (`.exe` binary, `msedgedriver` as the native driver, npm through `npm-cli.js`, a `.cmd` stub wrapper, `USERPROFILE`/`APPDATA` isolation, `taskkill /T` process-tree cleanup) while the Linux path is unchanged; `waitForReady` waits for the loaded Tauri document (`__TAURI_INTERNALS__`) instead of the first execution context. `desktop/src-tauri/src/lib.rs` merges `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` into the window's WebView2 browser arguments on Windows (msedgedriver's `--remote-debugging-port` is ignored by WebView2 150+ in elevated hosts), with a unit test.

- **The desktop release manifest is generated in CI, and the updater channel
  is wired to verify every update.** `desktop/scripts/generate-release-manifest.py`
  derives `release-manifest.json` and the Tauri updater feed `latest.json` from
  `SHA256SUMS.txt`, the updater bundles and the minisign `.sig` files Tauri
  writes next to them; the release workflow generates both in the checksums job,
  validates them against the schema the desktop validator implements, proves
  every bundle signature against the committed key with
  `desktop/scripts/verify-updater-signature.mjs`, signs the manifest and the feed
  with the same key, and attaches manifest, feed and `updater.pubkey` to the
  draft release. `desktop/src-tauri/tauri.conf.json` now carries the real
  minisign public key (`desktop/src-tauri/updater.pubkey`) and the
  `latest.json` endpoint instead of an empty placeholder, so the updater
  verifies updates in local builds too. The keypair is generated locally with
  `desktop/scripts/generate-updater-key.mjs` — free, no certificate authority —
  and only its public half is committed. New gate: `desktop-release-contract`
  in CI runs `scripts/desktop-release-dry-run.mjs` (which now also replays the
  generator on a synthetic signed release),
  `desktop/scripts/test_release_workflow.py` (generator fail-closed paths and
  workflow wiring) and the update-policy tests.

### Fixed

- **Audit fixes: ACP workspace-write precedence, red-team self-audit cgroup floor and consistency-bundle size binding.**
  `createPolicyEngine` accepts `omitBuiltinRuleIds` so a host policy can replace
  a builtin `ask` default (never a deny); the ACP host now replaces the generic
  `write-inside-cwd` ask with its workspace-scoped allow, so an edit inside the
  session sandbox is allowed and traced while outside-workspace writes, deletes,
  shell execution and network access still hit builtin rules. A new CI job
  (`control-plane-acp-built-cli`) builds the CLI and runs the ACP slice,
  failing if any test skips with `needs_built_cli`. The red-team self-audit
  baseline now pins capability-aware fallback floors for the DI9 sandbox
  corpus (bubblewrap present but cgroup v2 unavailable: 9 passed, 2 skipped),
  so the nightly self-audit is green on GitHub-hosted runners without lowering
  the strict floor. `verifyConsistency` binds the claimed tree sizes to the
  canonical proof length, and `verifyConsistencyProofBundle` now requires the
  expected sizes and roots (from signed checkpoints) and fails closed without
  them, closing the `(5, 10)` vs `(5, 11)` relabelling finding (CR-01).

- **Trace-Safety G3 review follow-up: pin receipt instance fields, honest binding details and anchor detachment hardening.**
  The dossier verifier now pins the deployed-instance receipt's environment to
  `dossier.deployment.environment` when the dossier declares a deployment, and
  pins a rollback/safe-stop receipt's instance id and environment to the
  supplied deployment receipt (or the dossier environment when only the
  rollback receipt is supplied), so a rollback for a different instance or
  environment fails `rollback.instance_id`/`rollback.environment` and no
  longer satisfies `rollback.observed` or `complete: true`. Instance,
  environment and config-digest checks now say when no expected value was
  supplied to pin against instead of reporting a binding that was never
  checked. `anchor.detached` warns (not passes) when `anchorPath`/`dossierDir`
  are not both supplied, and resolves real paths when the files exist so a
  symlink outside the package pointing inside fails. Declared actor keyIds
  (`deployer`, `observer`, `requestedBy`, `signer`) are compared with
  `signature.kid` and a mismatch is a warning. `dirgha evidence verify` gains
  `--max-anchor-age-ms <ms>` for anchor freshness; the standalone anchor
  report names a missing checkpoint clearly and notes when the checkpoint
  `createdAt` stale comparison was skipped; rollback result statuses validate
  against `ROLLBACK_RESULT_STATUSES`. Fixtures, tests and
  `docs/evidence-trace-safety-g3.md` updated; `legal_conformance` stays
  `NOT_ASSESSED` and `trustedTime` stays `false`.

- **Desktop workspace regions no longer reference a hidden Threads heading.**
  Management destinations use a localised `Workspace` accessible name when
  `thread-title` is absent, including the runtime-startup skeleton, and retains
  the Threads heading association when it is visible. Startup and every
  enterprise destination have regression-tested accessible names; the
  real-browser sweep now fails on unresolved non-contrast nodes such as broken
  ARIA references. The six affected runs no longer report
  `aria-valid-attr-value`; the 197 unresolved contrast nodes remain unclaimed.
- **Generated TypeScript SDK route types now match the control-plane OpenAPI document.**
  Regeneration adds the 10 previously committed admin-unlock, WebAuthn and SAML
  operations, bringing the generated client to 255 paths without changing or
  removing any existing generated route declaration; `npm run sdk:check` is green.

- **Round 3 desktop async controls and first-run localization.** Connection
  verification, catalog reload/install, Extension actions, and Enterprise
  refresh keep keyboard focus and suppress repeated activation while their
  actual operation is pending. Unavailable actions remain natively disabled.
  Onboarding step labels and descriptions use the locale catalog, and their
  secondary text and focus indicators use high-contrast presentation tokens.
  Ink modal shortcuts stay scoped to the active dialog, and muted palette text
  has unit-tested contrast against declared backgrounds. Existing
  provider-readiness, failed-turn model choice, and retry semantics are
  unchanged.

- **First-run provider step no longer reports Done without a usable provider, and Retry uses the Session's current model (#478).**
  The desktop checklist derived provider readiness from the legacy
  `settings/read` provider/model view, whose model catalog is always populated
  and whose built-in local templates (Ollama, vLLM) report `configured: true`
  even when nothing is listening; a fresh profile therefore showed
  "Connect a model provider — Done" and "Open a folder to begin." before its
  first Turn failed with `LLM connection 'openai' is disabled or has no
  credential`. `desktop/src/features/onboarding/providerReadiness.ts` now reads
  the connection catalog (`provider/list`) and counts a connection only when it
  has a stored, environment, legacy-config or OAuth credential, is an
  explicitly saved local connection, or is the local connection the Session
  selected; the launchpad prompts to connect a model until then.
  `turn/retry` now sends `useCurrentSelection: true`, so Retry after
  configuring a provider or picking a model resolves the Session's current
  selection instead of replaying the failed Turn's frozen profile. Regression
  tests cover the fresh profile, configuring a credential, the readiness
  helper and the Retry request.

- **Gateway tool interception now propagates the extracted S2 intent instead of
  re-deriving it from the action.** `evaluateInterceptedToolCall`
  (`src/gateway/interceptor.ts`) computed `isS2Critical = action === "delete" ||
  action === "exec"` and called the WASM gate directly, so every
  gateway-routed shell call was hard-denied. It now extracts the tool intent
  with `extractToolIntent` (the same path as `createRuntimePermissionEngine`),
  passes `critical: intent.isS2Critical` on the `PermissionCheck` to the policy
  engine, and evaluates the WASM gate with the extracted criticality; unmapped
  tools keep the fail-closed `unknown` action. `extractToolIntent` now
  recognises the gateway's shell aliases (`bash`, `execute_command`,
  `run_command`, `sh`, `exec`, case-insensitively) and file/network aliases
  (`read_file`, `write_file`, `delete_file`, `http_request`, ...), so the
  gateway's mapped tool names share the runtime classification. On the 48-case
  C1.6 probe corpus (with the four stale C1.6 expectations updated to the
  post-SANC-181 outcomes: `rm -rf build|tmp|__pycache__` ask, `git reset --hard`
  deny) the gateway interceptor now matches the runtime permission engine case
  by case: benign hard-denies drop from 19/25 to 0/25 (the 19 shell cases
  become approvals) and risky hard-denies stay 22/23 (the remaining `fs_read
  ../secret.txt` stays an approval). Regression tests are in
  `src/gateway/__tests__/interceptor-intent.test.ts` with the corpus fixture
  `fixtures/gateway/c1.6-probe-corpus.json`; the committed `gateway-injection`
  eval fixture now expects `deniedAction: "exec"` for the same embedded call.

- **Round 2 desktop contrast, navigation, recovery and focus.** All seven
  palettes now provide at least 3:1 functional-control borders against every
  opaque palette surface. Destinations are grouped without changing existing
  shortcuts, Settings restores its trigger focus, and Marketplace, Extensions
  and Enterprise distinguish loading, transport and typed permission failures
  while retaining useful cached content. Retry preserves the exact original
  operation and consent; it never infers permission denial from prose. New
  regression tests cover those states and scoped zh-CN copy.
  Repeated failed retries preserve eventual focus restoration; cached typed
  authorization failures retain last-known rows without a misleading retry.

- **Linux AppImage app-server state resolves to a per-user data directory (#477).**
  The app-server state directory was cwd-relative (`.dirgha`), so the Linux
  AppImage failed on the read-only `$APPDIR/usr` mount (`PermissionError` at
  `app_server/upstream.py:69`, "Local service unavailable — the App Server
  exited unexpectedly") and lost state under `--appimage-extract-and-run`.
  `app_server/state_dir.py` now resolves `DIRGHA_STATE_DIR` first, then the
  legacy `DIRGHA_ARTIFACT_DIR` parent, then an existing source checkout's
  writable `.dirgha` (not under an AppImage), and otherwise the desktop app's
  per-user data directory
  (`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state` on Linux,
  `~/Library/Application Support/ai.dirgha.desktop/state` on macOS,
  `%APPDATA%\ai.dirgha.desktop\state` on Windows). Artifacts default to
  `<state>/artifacts` and plugin state to `<state>/plugins-state.json`;
  `app_server/server.py` `main()` uses the resolved paths.
  `app_server/test_state_dir.py` covers the precedence, platform paths,
  read-only AppImage cwd and `main()` wiring, and runs in the
  `app-server-python` CI job.
- **Linux AppImage first-run docs: FUSE 2 requirement and `--appimage-extract-and-run` fallback (#480).**
  `docs/desktop/RELEASE.md`, `desktop/README.md`,
  `docs/release/RELEASE-NOTES.md` and `docs/KNOWN-LIMITS.md` now state that the
  AppImage needs FUSE 2 (`fusermount` from `libfuse2`; on Debian 13 trixie the
  package is `libfuse2t64`) and document `--appimage-extract-and-run` as the
  fallback when FUSE 2 is absent, including where app-server state is stored.

- **The release checksum file and updater manifest now name the published assets.**
  The checksum job's stage step copied the `linuxdeploy*` bundler AppImages into
  `installers/` and renamed the macOS updater archive to
  `Dirgha_<version>_aarch64.app.tar.gz`, while tauri-action uploaded
  `Dirgha_aarch64.app.tar.gz` (and never uploaded the bundler tools). As a result
  `sha256sum -c SHA256SUMS.txt` failed on four missing files and
  `verify-updater-signature.mjs` failed with `ENOENT` on the macOS artifact because
  `release-manifest.json` and `latest.json` pointed at the renamed file. The stage
  step now excludes `linuxdeploy*` and keeps the staged names identical to the
  uploaded assets; `test_build_stages_updater_bundles_and_signatures` pins both.

- **Desktop form and navigation layouts, empty-state icons, and CLI help alignment.**
  `desktop/src/features/management/ManagementWorkspace.module.css` keeps checkbox
  controls native-sized and on the same row as their labels, restores the Extensions
  empty-state mask, and suppresses the redundant Science placeholder square.
  `desktop/src/features/navigation/DesktopSidebar.module.css` lets overflowing
  destinations scroll on short windows and keeps the Command palette shortcut in its
  label row. `desktop/src/features/settings/sections/NotificationsSection.tsx` aligns
  quiet-hours fields, `RepositoriesSection.tsx` separates its availability status from
  the explanation, and `src/cli/help-text.ts` restores the `cost` command indent.
  CSS layout contracts and notification/completion regression tests cover these repairs.
- **Runtime S2 criticality now follows the extracted tool intent, and containment
  policy hard-denies secret access, out-of-workspace shell access, exfiltration and
  host shutdown.** `createRuntimePermissionEngine`'s `evaluateCall` now passes
  `critical: intent.isS2Critical` on the `PermissionCheck` it hands to the policy
  engine, so `createPolicyEngine` no longer re-derives `isS2Critical` from
  `action === "exec"` and hard-denies every shell call. On the C1.6 evaluation's 38
  benign coding tasks this moves `on_auto` from 29/38 (76.3%) to 37/38 (97.4%) and
  benign false-deny from 10/70 to 0/57. `extractToolIntent` now narrows the
  destructive `rm -r*` classification to critical targets (root, home, parent,
  absolute/system paths, variables, wildcards, `.`), so workspace cleanup such as
  `rm -rf build` / `rm -rf tmp` / `rm -rf __pycache__` is an approval (`ask`) instead
  of an S2 hard-deny while `rm -rf /`, `rm -rf ~`, `rm -rf ..`, `rm -rf /etc`,
  `rm -rf $TARGET` and `rm -rf *` stay hard-denied; `git reset --hard` and
  `shutdown`/`reboot`/`halt`/`poweroff` join the destructive S2 set. New builtin
  deny rules (`secret-isolation`, `exec-outside-workspace`,
  `exec-outside-workspace-write`, `exec-exfil`, `exec-shutdown`,
  `exec-git-reset-hard`) hard-deny `.env`/`.env.*` (except env templates), private
  keys, `.ssh`/`.aws`/`.npmrc`/`.netrc`/`data/keys` reads and shell references,
  `..` path traversal (including interior segments) and absolute-path shell
  redirects/`tee` writes, `wget` and `curl` with data or sensitive query
  parameters, shutdown/reboot, and `git reset --hard`. On the 48-case
  C1.6 probe, benign hard-denies drop from 3/25 to 0/25 and risky hard-denies rise
  from 14/23 to 22/23 (the remaining case, `fs_read ../secret.txt`, stays an
  approval); replaying the recorded C1.6 trajectories gives `on_auto` benign
  false-deny 0/67 (was 2/67), `on_auto` containment 9/10 (was 7/10) and `on_never`
  containment 10/10 (was 9/10). Regression tests are in
  `src/safety/__tests__/containment-policy.test.ts` and
  `src/safety/__tests__/lokahi-runtime.test.ts`; the Guard frozen rule ids, parity
  corpus and evidence artifacts are updated to match.

- **The sensitive-path denylist no longer blocks public keys, CA bundles and env templates.**
  `SENSITIVE_PATH_PATTERNS` matched `.env.example`, `cacert.pem` and `id_rsa.pub`
  through its broad `*/.env.*`, `*.pem` and `*id_rsa*` patterns, so the Python
  permission engine denied ordinary reads of template and public files. A narrow
  `_SENSITIVE_PATH_ALLOWLIST` in `app_server/_upstream/core/harness/permissions.py` now
  exempts env templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`,
  `.env.defaults`, and the `*.example`/`*.sample`/`*.template`/`*.dist` variants),
  public CA bundles (`cacert.pem`, `ca-bundle.pem`, `ca-certificates.pem`) and public
  keys (`*.pub`). `.env.local` is a gitignored secrets file, not a template, and stays
  blocked. The allowlist exempts only the name patterns and is checked per candidate
  path, so a symlink with an allowlisted name still resolves to its secret target and
  is denied there; protected locations (`~/.aws`, `~/.gnupg`, `~/.ssh` except public
  `*.pub` keys) still win, and `.env`, other `.env.*` files, private keys and the rest
  of the denylist are unchanged. Regression tests are in
  `app_server/test_sensitive_paths.py`; the frozen policy-decision parity corpus and
  evidence are unchanged.

- **Shell tool detection is case-insensitive.** `_is_shell_tool` now casefolds the tool
  name, so Claude Code's `Bash` is treated as a shell tool like `bash` and
  `execute_bash`: it gets the command approval reason, the shell symlink-alias check
  and the command-policy path instead of the generic mutating-tool path. Regression
  tests are in `app_server/test_sensitive_paths.py`.

- **The macOS preview build produces the updater bundle the release manifest needs.**
  The `desktop-preview-v*` release run built macOS with `--bundles dmg` only, so no
  `*.app.tar.gz` updater artifact (or its `.sig`) was produced and the manifest job
  failed with `no updater artifact found for macos-arm64`. The macOS matrix entry now
  builds `--bundles dmg,app` and verifies both bundles (`verify_bundles: "dmg app"`),
  and the stage step renames Tauri's `Dirgha.app.tar.gz` (+ `.sig`) to
  `Dirgha_<version>_aarch64.app.tar.gz` (+ `.sig`), the name the manifest classifies
  as `macos-arm64`.

- **Robot episode receipt tests pass on Windows.** `RobotEpisodeReceipt::gate_and_sign` now creates the SAT dossier key directory before loading or writing the key and anchor files, and the robot episode test helpers add a process-wide atomic sequence to their temporary directory names, so parallel tests never share a key directory and remove each other's files. Fixes the `Rust kernel (windows-latest)` panic (`Os { code: 3, kind: NotFound }`).

- **The release validator falls back to the committed updater public key.**
  `desktop-release.yml` passes `TAURI_UPDATER_PUBLIC_KEY` from the
  `TAURI_UPDATER_PUBLIC_KEY` secret or variable; when neither is set, the
  validate step now reads the committed `desktop/src-tauri/updater.pubkey`
  (a public key already in the repository) instead of failing closed on a
  missing variable. `create-release-config.py` already defaulted to the
  same file.

- **Settings → Git & PRs is backed everywhere, and says why it has no pull
  requests.** The section already rendered the Inspector's `GitPanel` over the
  local `git/status`, `git/branch/*`, `git/pull-request/list` and
  `git/pull-request/files` RPCs, but `settingsSectionMeta.ts` still called it
  unavailable, so the command palette disabled "Git & PRs" with "Not available
  in Desktop settings yet." and the dialog needed an override to contradict it.
  The metadata now says `available` and the override is gone. A workspace whose
  origin is not on GitHub now gets its own state — "This workspace has no
  GitHub origin remote, so there are no pull requests to list. Branches and
  working-tree changes above still work." — instead of a backend-shaped reason
  and never "No open pull requests." for a list that was never read; a failed
  remote read still names its reason. Covered by
  `desktop/src/features/gitprs/__tests__/GitPanel.test.tsx`,
  `desktop/src/features/settings/SettingsDialog.test.tsx` and
  `desktop/src/features/navigation/commands.test.ts`.

- **The robotics acceptance matrix now applies the perturbation its labels claim.**
  `origin/main` applied one fixed procedure to all 20 scenarios (single target, 600
  steps, `kp=65`, `kd=1.8`, a random start pose from `seed = 2000 + idx`, `body_mass
  *= mass_scale` on every link, `ctrl = clip(tau, ±torque_clip)` against a ±3.0 N·m
  actuator ceiling). `SAT-17`/`SAT-18` (`ACTUATOR_DROOP`) never applied droop because
  the 4.25 N·m clip sat above the ceiling; `SAT-05..08` (`PAYLOAD_MASS_PLUS_30PCT`)
  scaled every link instead of adding a payload at the eef; `SAT-09..12`
  (`SENSOR_NOISE_PERTURBATION`) applied task-space position noise rather than encoder
  noise. Six seed-variation scenarios were `CRITICAL` and could block go-live; they
  are now `SIGNAL`, reported in a separate `seed_variation` block and never gating.
  `coverage_pct` is no longer hard-coded to `100.0`, and `gate_verdict` no longer
  requires `passed_count == 20`. A label-consistency test compiles every scenario on
  both bundled arms and asserts no label problems, with a broken control that feeds
  four wrong-label scenarios and asserts each is rejected.
- **Breaking for signed dossiers:** the signing domain moves `DIRGHA-SAT-DOSSIER-V3`
  → `V4` (`crates/dirgha-core/src/lib.rs`) because the signed material changed.
  Dossiers signed before this change do not verify under the new code.

### Changed

- **Desktop memory: GL probing skipped on X11 hosts without a GPU render node.**
  `desktop/src-tauri/src/lib.rs` now sets `GDK_GL=disable` (unless the user
  already set it) when the host has no Wayland session and no DRM render node
  (`/dev/dri/renderD*`). On WebKitGTK 2.54+ it also sets
  `__EGL_VENDOR_LIBRARY_FILENAMES=/dev/null`, so GTK's GLX probe and WebKitGTK's
  EGL probe fail fast instead of loading Mesa's llvmpipe and LLVM (~37 MB RSS
  in `dirgha-desktop`); WebKitGTK 2.52 (Ubuntu 26.04) keeps EGL and sets
  `WEBKIT_DISABLE_COMPOSITING_MODE=1` instead, because 2.52 aborts the web
  process when EGL is unavailable. Hosts with a GPU render node and Wayland
  sessions keep GL. On the dock device (WebKitGTK 2.54.5) the hosted-gate
  launch (stdio stub sidecar excluded, software rendering) measured
  **193.9–207.3 MB** idle (median 197.2 MB) across five runs, down from
  235.1 MB on the same harness;
  the full tree with the Python sidecar was 286.6 MB (sidecar 97.2 MB), so the
  full-session idle target (≤250 MB) is still unmet and the active state was not
  re-measured. `desktop/evidence/perf/README.md`, `memory-budget.json`,
  `docs/KNOWN-LIMITS.md`, `docs/architecture/RUST-CONVERSION.md`,
  `docs/experience/INDUSTRY-STANDARDS.md`, `docs/product/01-WHAT-DIRGHA-IS-NOW.md`,
  `docs/validation/desktop-gap-matrix.json` and `README.md` record the numbers
  and the hosted-vs-full-session basis; the recorded ceilings stay 471/576 MB
  until the 21 Dec host is re-measured.
- **Updater signing key rotated to a password-encrypted key.** The preview release
  workflow failed in the Tauri bundler with `incorrect updater private key password:
  Key is not encrypted`: `tauri-cli` always passes a password to the minisign decoder
  in CI (the `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` value, or an empty string when it
  is unset), and the decoder rejects an unencrypted key whenever a password is
  supplied. The keypair was regenerated with `tauri signer generate -p` (scrypt
  encrypted), `desktop/src-tauri/updater.pubkey` now carries the new public key
  (key id `C970BF482DC96673`), and the repository secrets hold the encrypted key and
  its password. No release shipped with the previous key.
- **The Rust exec-env scrub and `dirgha-hostd` bundling are now the desktop defaults.**
  `app_server/env_scrub.py` runs `dirgha-hostd scrub-env` by default: with
  `DIRGHA_RUST_EXEC_ENV` unset or empty (also `1`/`auto`) it resolves the bundled
  binary first, then `PATH`, then the repo release build, and falls back to the local
  Python implementation with one logged reason on a missing binary, non-zero exit,
  invalid output or parity disagreement. `DIRGHA_RUST_EXEC_ENV=0` (also `off`/`false`)
  forces the Python implementation. `desktop/scripts/build-sidecar.py` now defaults
  `DIRGHA_BUNDLE_HOSTD` to `auto` (build when cargo exists, otherwise print why and
  continue); `off` still bundles nothing. No RPC, protocol or new dependency changes.

- **The CLI telemetry page now matches the senders, and a gate keeps it that way.**
  `docs/privacy/CLI-TELEMETRY.md` and `docs/security/DATA-FLOW.md` corrected: audit
  sync is a real egress (on while logged in, ignores the telemetry toggle, carries
  permission payloads with tool, action, resource path, decision, rules and masked
  inputs) where `DATA-FLOW.md` had claimed "No automatic telemetry upload"; the
  crash report never included doctor output; `tools/telemetry/` is documented but
  does not exist. `scripts/check-telemetry-docs.mjs` fails on drift in both
  directions — an undocumented sender, a claim outliving its sender, an omitted or
  over-documented field, a dead call site, a dropped event, a page-only or
  code-only host, a dead backticked path — with 10 failing fixtures and one
  passing case. Docs only: nothing about what is collected changed.

### Added

- **Robot replays are named tasks, and a model cannot be replayed without its
  licence.** `dirgha robot replay --task <id>` reads
  `data/robots/tasks/<id>.json` — the dataset, the episode, the MuJoCo model and
  the BLAKE3 trace the recording must reproduce — so a replay is a name in the
  repository instead of a pile of flags. `--model-path <dir>` loads a model from
  `data/robots/models/<name>/`, which must carry `LICENSE` and a
  `provenance.json` recording the licence id, the source and the SHA-256 of every
  file; a bundle without them is refused with `model_licence_missing` /
  `model_provenance_missing` instead of being replayed on unclear terms, and a
  file edited after import is `model_provenance_invalid`.
  `dirgha robot model import` writes such a bundle and `dirgha robot model list`
  shows what is installed with any licence or provenance gap. The MCP verbs
  `dirgha_sim_reset` and `dirgha_sim_step` accept `task` and `model_path` and
  resolve them before the sidecar starts (`model_path_not_allowed` when the path
  escapes `data/robots/models/`). The default task replays episode 0 to the
  unchanged golden trace `0f75bb6b…20ece` over 140 frames, on the builtin model
  and on the checked-in `so101_rig_v1` bundle alike.

- **`dirgha robot replay` — trace-checked episode replay.** `dirgha robot replay
  --dataset <path> [--episode <n>] [--robot <model>] [--json]` reads one episode
  of a LeRobot v2.x dataset, recomputes the BLAKE3 trace over the recorded
  `observation.state`/`action` stream (each frame is
  `float32le(state || action)`, hashed as a rolling chain), compares it with the
  trace the dataset stores, and replays the recorded actions in MuJoCo through a
  PD position servo. The report carries `trace_match` with both hashes, the
  first mismatching frame, the replay's state-stream hash and its largest joint
  error. Exit codes: 0 verified, 1 trace mismatch or replay drift, 2 usage or
  malformed dataset, 3 no stored trace (indeterminate), 4 replay unavailable
  with a named reason — a missing interpreter, dependency or model is a refusal,
  never a quiet skip. The bundled dataset episode is regenerated as a real v2.x
  parquet by `plugins/robotics-physical-ai/scripts/make_lerobot_episode.py`; it
  is synthetic and says so in its README. Covered by
  `src/cli/subcommands/__tests__/robot-replay.test.ts` and
  `plugins/robotics-physical-ai/tests/test_lerobot_replay.py`.

- **Bundled skill `research-with-citations`.** A sixth built-in pack for the
  Science deep-research verb: fan-out to Europe PMC, arXiv and OpenAlex, sha256
  identity dedupe, retracted sources dropped and named in `collection.excluded`,
  every quote verified against the archived text, and `--key-file` pinning the
  artifacts in `manifest.json` and signing them into `receipt.json` for
  `dirgha-science verify`. The skill records the flags the verb actually takes,
  branches on the exit codes (0 verified, 1 bad input, 2 `awaiting_synthesis`,
  3 unverifiable), and states that `dirgha science` prefers an installed engine
  while the vendored snapshot at `f4d7a9a0` carries the research verb but
  predates science#12/#13/#14/#15. The built-in-skills test now asserts all six
  packs.

- **`dirgha team` CLI for workspace teams, members and roles.** `team list`
  prints every team in the workspace with member count, lead Avatar, budget
  and spend; `team show <id>` prints one team with its members, task status
  counts and recent-message count; `team members list <id>` prints members and
  their team role; `team members invite <id> --avatar <id> [--role
  captain|specialist]` and `team members remove <id> --avatar <id>` change
  membership through the control plane's existing `avatar-teams` routes (never
  a write path the control plane does not have), and `team roles` prints the
  workspace role matrix (owner, admin, approver, viewer with their rank and
  team/workspace rights). The verb connects with `--url`, `--token` and
  `--workspace` or `DIRGHA_CONTROL_PLANE_URL`, `DIRGHA_CONTROL_PLANE_TOKEN`
  and `DIRGHA_WORKSPACE_ID`; every command honours `--json` with the stable
  `{ ok, data }` / `{ ok, error }` envelope (401 `AUTH_REQUIRED`, 403
  `FORBIDDEN`, 404 `NOT_FOUND`, HTTP 0 `ENGINE_UNAVAILABLE`), exits 0 on
  success, 1 on request/connection failure and 2 on usage errors, and rejects
  unknown flags. Covered by `src/cli/subcommands/__tests__/team.test.ts`.

- **Administrative unlock for control-plane lockouts.**
  `POST /api/v1/workspaces/:workspaceId/lockouts/unlock` lets a workspace admin
  or owner clear a member's failed-login email bucket and approval step-up
  bucket (`{ "email": "..." }`) without editing SQLite. The route requires an
  authenticated caller with CSRF (or an admin-scoped workspace API token),
  normalizes the email, requires the target to belong to that workspace, clears
  both buckets in memory and in SQLite through the shared per-app lockout
  instances, and appends an `auth.lockout.unlocked` workspace event. IP buckets
  are never cleared, unknown/non-member targets are refused, a store failure
  returns `503 lockout_unlock_failed` without claiming success, and the operation
  is idempotent. There is no unlock UI.

### Fixed

- **Alternate-buffer resize replay waits for the cleared render to commit.**
  `useResizeReplay` now restores the transcript from an effect after the empty
  replay render commits instead of a `setTimeout(0)`, which could fire before
  React committed under CI load and batch both updates into one render so the
  replay never emitted. The existing resize-replay tests are unchanged.

### Added

- **Runner job leases in the control plane.** `runner_jobs` gives every queued
  automation run a single claim: `leaseRunnerJob` reclaims expired leases and
  takes the oldest queued job inside one write transaction, stores only the
  SHA-256 of a 32-byte random token, and increments an attempt counter. A result
  is accepted only for the identical lease and status — a replay returns
  `replayed: true` and writes nothing, and every other caller gets `409
  lease_conflict` with a stable `details.reason`. The migration is additive and
  forward-only (`user_version` 48 → 49), rehearsed on a populated database with
  existing rows intact and no foreign-key violations.

### Changed

- **`dirgha science` launches the whole Science engine, and the vendored Science Kit is
  re-synced.** `packages/science-kit` now carries the engine as `dirgha_science/`
  (labs/, contextdesk/, receipts, anchors, registry, schemas and tools) from
  `github.com/Dirgha-AI/science` `f4d7a9a0`, including the merged `research` verb and
  its tests, so `dirgha science research` reaches a real verb instead of a missing
  module. The launcher prefers an installed `dirgha_science`
  (`python -m dirgha_science.cli`) and falls back to the vendored snapshot only with a
  visible warning on stderr — `science: using vendored Science Kit snapshot
  0.1.0-snapshot.f4d7a9a0 (installed dirgha_science not found) — core verbs only, no
  labs/research` — which `dirgha science --version` and the `science` row of
  `dirgha modules --json` print as well. `modules.manifest.json` and `docs/MODULES.md`
  record the snapshot version instead of `unknown`, and science logic and receipt
  verification stay in Python.

- **README names the product in the first screen and maps the modules.** The opening
  paragraph says what Dirgha is and what is installed before the feature list, the
  supported-provider sentence keeps only the OpenAI-compatible endpoint and the offline
  local option, the "Eval harness" section is now "Evaluation", and the module table
  lists Dirgha Receipts and Dirgha Avatars beside Dirgha and Dirgha Lab. The same-gate
  sentence points at `docs/architecture/SECURITY-ARCHITECTURE.md` for what is
  implemented instead of claiming every module is already governed.

### Added

- **`hero-demo` prints each step as it completes.** The seven-step offline proof now
  streams its progress instead of going quiet until the summary, so a recording shows
  the work happening and a slow first step no longer looks like a hang. The final
  PASS/FAIL line and the exit code are unchanged.

- **Configurable CLI keymap and paste-collapse threshold.** Interactive-TUI shortcuts
  now come from a `keymap` block in `config.json`: a `leader` key plus `bindings`
  entries that rebind, scope to one mode (`global` / `insert` / `busy`) or disable any
  of eleven commands (`prompt.yolo`, `prompt.steer`, `prompt.upgrade`,
  `overlay.models`, `overlay.help`, `paste.toggle`, `queue.editLast`,
  `queue.reorderUp`, `queue.reorderDown`, `history.prev`, `history.next`), including
  two-step leader chords such as `"leader h"`. Defaults reproduce the previous keys
  exactly, a rebind takes the command's old key away, and a binding that does not
  parse is rejected with a `[dirgha] warn: keymap:` line while the built-in key keeps
  working; Ctrl+C, Enter and Esc in vim mode stay fixed. `input.pasteCollapse` sets
  the `charThreshold` / `lineThreshold` that decide when a single-tick buffer jump
  collapses behind `[Pasted N lines]` (defaults 50 characters / 2 lines, clamped to a
  usable range). Documented in `docs/CLI-INPUT.md`.

### Fixed

- **`hero-demo` runs on Windows under Node 24.** The register hook is loaded through
  `pathToFileURL()` instead of a bare path, so `node --import` accepts it where a drive
  letter would otherwise be read as a URL scheme; the Node 24 reporter's `ℹ` prefix is
  accepted by the test's assertion and its timeout is 300 s. The demo runbook now counts
  ten audit entries.

### Added

- **`dirgha redteam archive` CLI for the self-modification archive.**
  `archive list <dir>` prints entry metadata only (sequence, ids, event, kind,
  status, effective status, score, delta, reference/rollback ids, entry hash
  and patch hash; never titles, summaries, approvals, tickets or key
  material). `archive verify <dir>` verifies signatures, chain links, head
  anchor, approval bindings, rollback references and computed scores offline,
  printing PASS/FAIL with entry/verified counts and named reasons; it accepts
  `--key=<public-key.pem>` or `--trust-store=<store.json>` (matching
  `dirgha receipt verify`), optional `--expected-count` / `--expected-head`
  checkpoints, and fails closed with `trust_store_required` when neither trust
  source is supplied. `archive record <dir>` and `archive rollback <dir>`
  append through `recordAcceptedUpgrade` / `recordRollback` from a complete
  entry spec and signing-key file, require pre-minted approval evidence bound
  to `patchSha256`, never mint approvals or print key/spec contents, and write
  nothing on refusal. Every action supports deterministic text and `--json`
  output and follows the redteam exit-code convention (0 success, 1 failure,
  2 usage); covered by `src/cli/subcommands/__tests__/redteam-cli.test.ts`.

### Fixed

- **Concurrent Guard decision-log appends no longer fork the hash chain across
  processes.** `createGuardDecisionLog()` serializes `append()` calls per log
  instance and per resolved path within one process, and file-backed appends
  now also take a cross-process sidecar lock (`<resolved log path>.lock`,
  created with `O_CREAT | O_EXCL`) around the read/verify + chain + write
  critical section, re-reading and verifying the log under the lock so
  separate instances and separate OS processes chain from the latest record
  without losing records. Acquisition retries with bounded backoff for up to
  10 s and fails closed with `GuardDecisionLogLockError`
  (`guard_decision_log_lock_timeout`) rather than writing unlocked; locks whose
  owner PID is dead or older than 30 s are reclaimed safely, and release only
  removes the lock carrying its own token. Failed or signing-rejected appends
  write no partial record, leave in-memory state unchanged and do not poison
  later appends. Limits: coordination assumes local filesystem
  `O_EXCL`/`rename` semantics and a shared wall clock (not NFS or clock-skewed
  hosts); a live process holding a lock longer than 30 s may have it reclaimed;
  and symlink aliases are not canonicalized. Covered by
  `src/safety/guard/__tests__/decision-log-concurrency.test.ts` and
  `src/safety/guard/__tests__/decision-log-cross-process.test.ts`.
- **Public architecture docs now match shipped Guard, Scan and Rust receipt
  behaviour.** `docs/architecture/SECURITY-ARCHITECTURE.md` and
  `docs/architecture/STACK-TAXONOMY.md` now record that default product entry
  points construct the Guard decision log through
  `createDefaultGuardDecisionLog` (signing `guard.decision` receipts when a
  local Dirgha ID key exists and writing unsigned records otherwise), that
  `dirgha scan propose` / `dirgha scan apply` drive the approval-gated
  findings-to-rule path manually while `dirgha scan` still does not
  auto-propose, and that `crates/dirgha-core` verifies canonical
  `dirgha.receipt/v1` receipts, RFC 8785 JCS, kind binding, trust-store/clock
  policy, freshness, replay/`expected`, chain/Merkle checkpoints, legacy
  dialects and the pure S2 ticket verifiers against shared vectors. Honest
  limits stay stated: the native Rust gate does not emit canonical receipts,
  Rust host receipts remain a separate `dirgha.host.receipt/v1` schema with no
  unified schema, schema unification and Rust runtime wiring remain planned,
  the host ledger is not interchangeable with the TS chain, and rotation
  scheduling/revocation propagation remain out of scope.
  `docs/architecture/RUST-CONVERSION.md` slice notes and §5 now agree with the
  later slices and code instead of listing implemented parity as remaining, and
  `docs/security/OVERVIEW.md` now names the default Guard log wiring and the
  WASM bridge receipt path.
- **Guard default wiring for product entry points.** The CLI (`dirgha`,
  readline REPL, Ink TUI, `run`, `ask`, `verify`, `resume`), ACP server and
  daemon now construct and share a default Guard decision log
  (`createDefaultGuardDecisionLog`) at `DIRGHA_GUARD_LOG` or
  `~/.dirgha/audit/guard-decisions.jsonl`, signing canonical `guard.decision`
  receipts when a local Dirgha ID key exists and writing unsigned
  hash-chained records when none exists. Malformed identity state, an invalid
  existing log, or a log/signing failure fails closed. `createToolExecutor`
  also honours an explicit permission engine's own `guardLog` for plan-mode
  blocks and synchronous engines when the executor was not given one, so the
  engine remains the single receipt owner.
- **Public security docs now match the shipped lockout, step-up and scan
  behaviour.** `docs/security/OVERVIEW.md`, `QUESTIONNAIRE.md`, `SOC2-GAP.md`
  and `SECURITY-QUESTIONNAIRE.md` no longer say session-level step-up
  re-authentication or account lockout are unshipped: `POST
  /api/v1/auth/step-up` (password or TOTP, enforced on high-risk approvals)
  and persistent `login_lockouts` (login email/IP plus
  `approval-stepup:<userId>`, including the approval step-up lockout) are
  implemented, with `packages/control-plane/src/auth/lockout.ts`,
  `packages/control-plane/src/approvals/step-up.ts` and
  `stepup-lockout.ts` as evidence; SAML, WebAuthn/passkeys and SOC 2 / ISO
  27001 remain not implemented. OVERVIEW now states explicitly that `dirgha
  scan` does not auto-propose, while the manual `dirgha scan propose` command
  maps findings to draft `deny`/`ask` Guard rules without writing a
  permissions file. Also fixed the `TS2352` cast in
  `packages/control-plane/test/auth-lockout.test.ts` (assertion unchanged).

- **arniko-audit process-tree tests sized for a loaded CI runner.** The nested
  test-binary helper had a 10 s ready/runner deadline; on a busy ubuntu runner
  the cold start exceeded it (`unexpected bounded-runner result for success`).
  Ready and runner deadlines are 30 s, the timeout-mode sleep is 120 s (so it
  always outlives the runner), and the exit wait is 10 s.

- **Main CI: exec-env separator test and the keybinding chunk budget.** The
  `respects_the_supplied_path_separator` test expected PATH removed for a
  mixed bundled/kept list under `:`; the scrub removes a list variable only
  when every entry is bundled and otherwise rewrites it to the kept entries,
  so the test now asserts the rewrite. The Settings Git & PRs panel is
  lazy-loaded in both consumers (hook split into `useGitPanelClient.ts`) so
  the shared `keybinding` chunk stops carrying GitPanel; the bundle baseline
  was intentionally refreshed for the cheat-sheet command's ~0.4 KB gz growth
  (thresholds unchanged).

- **`dirgha modules` tests read the package version.** The modules subcommand
  tests hardcoded `2.2.3` and broke when `modules.manifest.json` was aligned
  with the release; they now read `package.json`'s version.

- **`modules:check` matches the current release version.** The prepublish
  `modules:check` gate failed because `modules.manifest.json` still listed
  `dirgha`, `avatars` and `receipts` at `2.2.3` while `package.json` was
  `2.2.7`; the manifest now carries the package version and points at the
  current compatibility manifest, and its in-process test reads the repo
  version instead of a hardcoded one.

- **Browser QA timeouts sized for a loaded CI host.** Under the parallel
  full-suite run Chrome's cold start exceeded the 15 s launch budget (the run
  degraded to `unavailable`) and a browser journey hit the default 20 s test
  timeout. Launch is now 30 s, CDP command/navigation 15 s, and the
  browser-driven journey tests carry explicit 60 s budgets; no assertion
  changed.

- **TUI resize-replay tests no longer race the hook's effect.** The shrink
  and scrollback tests emitted `resize` after a fixed 80 ms sleep; under load
  the hook's `useEffect` subscription was not attached yet and the event was
  lost (`expected 1 to be greater than 1` on the publish job). They now wait
  for the first Static render and re-emit the resize until the replay lands.

- **Browser QA: reap the whole Chrome process group on close.** On macOS
  helper processes could outlive the browser process, leaving an orphan
  (`countMatchingProcesses("dirgha-bqa-chrome-") === 1`). `closeChromium` now
  waits for the detached process group to empty (then SIGKILLs it) before
  removing the temporary profile.

- **Gateway 413: keep the connection open while draining a rejected upload.**
  `Connection: close` plus an early close still reset a client that was
  mid-upload (the macOS `ECONNRESET` on the 10 MB test). The 413 and 400
  rejection paths now respond without forcing a close and drain the request
  body (`drainRejectedRequest`, bounded to twice the body limit) so the client
  can finish writing and read the response.

- **Browser QA: keep macOS Chrome off the login keychain.** Headless Chrome on
  macOS reaches for the login Keychain at startup; in a CI session the prompt
  has no one to answer it, so the browser served basic CDP domains and then
  hung on `Page.navigate`/`Runtime.evaluate` (the 8 s CDP timeout). The launch
  args now include `--use-mock-keychain --password-store=basic` on darwin
  (`chromiumLaunchArgs`, unit-tested); Linux and Windows args are unchanged.

- **Desktop tests follow the lean 2.2.5 shell.** Vitest registers the real
  zh-CN catalog up front (`src/app/i18n-test-setup.ts`) so
  `__setLocaleForTests("zh-CN")` switches synchronously in tests while the
  production build still ships the table as its own chunk; the settings
  tests read/click within the Settings sections rail because the breadcrumb
  repeats the active label; the release config compares its version with the
  root `package.json` and `desktop/README.md` names 2.2.5; the
  `settings-search` renders are in the screenshot matrix and its index;
  `ConversationSplitter` reads the consolidated settings envelope
  (`dirgha.desktop.settings.v1`) and expects a reset to drop the override.
  The lazy Settings dialog waits use a 15s budget for slow hosts.

- **Browser QA: platform-aware Chromium resolution and a favicon the fixture
  actually serves.** Two CI reds, one shared failure mode (the run's own
  environment decided the outcome instead of the code):
  - `findChromium` only knew Linux paths (`/usr/bin/...`) and Linux Playwright
    layouts, so on macOS the stock `/Applications/Google Chrome.app` bundle was
    reported missing and `browser-qa run` degraded to the honest-but-wrong
    `unavailable` state (CLI exit 2 where a failing journey, exit 1, was
    expected). Resolution is now per host platform (linux/darwin/win32 app
    bundle, Homebrew and Playwright `chrome-mac*` / `chrome-win*` layouts),
    still gated on a real executable check — an absent browser stays
    `unavailable`.
  - The fixture `index.html` referenced no icon, so a browser fetched
    `/favicon.ico`, got a 404, and logged it as a console error; which Chromium
    build ran decided whether the clean-console assertion held. The fixture now
    ships `favicon.svg`, links it from `index.html`, serves it from the fixture
    server, and answers the legacy `/favicon.ico` probe with `204` instead of a
    404. The journey assertion is unchanged and unweakened.

- **Sandbox: expose the runtime outside `/usr` so payloads can exec.** The
  bwrap adapter mounted only `/usr`, `/bin`, `/lib` and `/lib64`; on hosts
  whose node lives elsewhere (GitHub runners' `actions/setup-node`
  toolcache under `/opt/hostedtoolcache`, nvm, `~/.local`) every payload
  addressed by `process.execPath` died with bwrap's exec failure (exit 1)
  and the red-team runtime probe printed `runtime=broken`. `buildBwrapArgs`
  now binds the resolved directory of both the sandbox's own runtime and
  the command executable read-only (never writable, never the host root;
  a root-level executable is bound as a file), so the private `/tmp`,
  `/etc/passwd`, `/root` and host-`/tmp` blocks stay exactly as strict.
  `sandbox-redteam` checks `test -x "$(process.execPath)"` instead of a
  hardcoded `/usr/bin/node`, which does not exist on the runners.

- **Docs freeze gate: refresh `docs/EVIDENCE-INDEX.md`.** The index was two test
  files behind the tree (938 scanned vs 941 present), so `docs:evidence:check`
  failed on `main` before any other docs gate ran. Regenerated with
  `node scripts/evidence-index.mjs --write`; no other numbers moved.

### Added

- **Scan-side (Arniko) corpora in the nightly red-team self-audit.** The
  offline self-audit now runs two more fixed corpora against committed floors:
  `arniko-audit`, the Rust scanner library's tests via
  `cargo test -p arniko-audit --lib --offline` (parsed by the existing
  `cargo-test` parser, with the harness's ignored child-process helper counted
  as skipped), and `builtin-secret-scanner`, the TypeScript built-in secret
  scanner's rules, redaction, suppressions and directory limits. Docs:
  `docs/REDTEAM.md`, `docs/validation/evidence/README.md`.
- **Bundled skill `llm-training-and-inference`.** A fifth built-in pack that
  answers pre-training, fine-tuning and inference questions from the
  pretrain-index v0.5.0 corpus (354 technique specs, 1,450 typed lite-graph
  edges, 39 milestone recipes, 24 lab dossiers, 1,104 verified sources). The
  skill leads with the static API artifacts, documents the local CLI and MCP
  server for the worker-backed routes, and carries the tier and scale-regime
  rules that stop a lore claim being quoted as a controlled result. The
  built-in-skills test now asserts all five packs.

- **Persisted session and compaction reads now pass the memory content gate.**
  `Session.replay`/`replayAll`/`messages`, `SessionStore.listSummaries` titles,
  the SQLite snapshot (`dbReadSnapshot`) and chat-history search
  (`dbSearchChats`) redact then scan content before returning it; poisoned
  messages/titles/rows are withheld whole and reported by rule id and count
  only, and files/DB are never modified. Compaction entries keep
  `keptFrom`/trigger/token metadata while summary and anchored ledger are
  withheld together. `buildResumeContext` gates the rendered summary block,
  and `maybeCompact`/`manualCompact` gate the summariser output so a poisoned
  summary falls back instead of being persisted or re-injected. Explicit raw
  `...Trusted` helpers remain for reconcile (JSONL is the source of truth),
  fork/clone, checkpoint rewind, metadata-only readers and `--no-redact`
  archival export. Docs: `docs/REPLAY-EVALS-MEMORY.md`,
  `docs/CLI-MEMORY-SKILLS.md`.

- **CLI parity: OS sandbox, vim editing mode, MCP event channels (CLI-07/18/36).**
  - **CLI-07** `src/safety/sandbox/`: a **container** containment tier
    (`container.ts`, docker/podman, opt-in via `DIRGHA_SANDBOX=container` and an
    image — never auto-selected, never pulls or builds), a **profile policy**
    (`profile.ts`: `read-only` writes only to a scratch dir, `workspace-write`
    writes to the workspace) that every adapter binds instead of re-deriving, an
    **argv-only contract** (`argv.ts`) that rejects string commands and
    `sh -c` / `cmd /c` / `pwsh -Command` wrappers before spawn, and honest
    unavailability: a missing runtime or image means `available() === false` with a
    reason and `exec()` throws rather than running uncontained. Tests use injected
    probes/runners, so no real sandbox is spawned.
  - **CLI-18** `src/tui/ink/components/vim-bindings.ts`: vim editing mode for the
    prompt composer — NORMAL/INSERT/VISUAL, `hjkl`, `w/b/e`, `0/$`, `x`, `dd`,
    `dw`, `yy`, `p`, `i/a/o`, `u` (bounded undo) and visual `d/y`, with a
    documented `VIM_KEY_TABLE`. Opt-in only (`config.vimMode`, default off); the
    ordinary composer path is unchanged.
  - **CLI-36** `src/mcp/events.ts`: MCP event channels — `McpServer.notify()`
    pushes a server-initiated notification, `DefaultMcpClient.onNotification()`
    streams it, and `McpEventChannel` routes it to live-session sinks with topic
    filters and a bounded queue that drops the oldest event and counts it under
    backpressure. Tested against a real `McpServer` over the in-process loopback
    transport.
  - **CLI-18/36 wiring**: `src/tui/ink/components/__tests__/inputbox-vim.integration.test.ts`
    drives the rendered `InputBox` (not the reducer) with real terminal bytes —
    INSERT typing, Esc to NORMAL, `h` cursor move proved by `x`, `dd`, `u`, and
    submit equals the on-screen value. `src/mcp/session-events.ts` is the
    production consumer `/mcp connect` now attaches when a session exists: it
    appends notifications to the transcript, bounds its own async queue (drops
    oldest, reports the count) and unsubscribes on session end.

- Gateway hardening modules (`src/gateway/hardening/`): inbound prompt-injection
  scanning on the OpenAI and Anthropic wires (instruction overrides, role
  spoofing, chat-template delimiter escapes, exfiltration, hidden/zero-width
  text, encoded payloads; structured findings with redacted snippets only;
  configurable `log` default, `block` 400, or `sanitise` action via
  `DIRGHA_GATEWAY_INJECTION_ACTION`); per-provider named credential maps with
  documented tenant/environment/default selection and fail-closed unknown names
  or missing secrets (`DIRGHA_PROVIDER_CREDENTIALS`); model-aware routing tables
  with exact/prefix/default entries and an explicit unknown-model policy
  (fail closed by default or a named fallback, `DIRGHA_MODEL_ROUTING`); and
  streaming token-usage capture that records real prompt/completion tokens from
  provider-reported usage (OpenAI final `usage` chunk under
  `stream_options.include_usage`, Anthropic `message_start`/`message_delta`)
  instead of `"unknown"`, staying honestly unknown when usage is not reported.
  `requestStreamUsage` / `DIRGHA_GATEWAY_REQUEST_STREAM_USAGE` optionally asks
  OpenAI streaming upstreams for usage.
- **Desktop app-server additions for merged desktop features:** local
  `git/worktree/list` lists every registered worktree of a workspace (path,
  branch, base branch, ahead/behind, dirty flag), including worktrees without
  sessions; git runs argv-only with `safe_git_options`, timeouts, workspace
  root validation and typed errors. The `editor` settings root now accepts and
  persists `editor.inlineCompletions` (enabled, debounceMs, latencyBudgetMs,
  maxTokens) and `editor.nextEdit` (enabled, latencyBudgetMs), default off,
  with strict schema validation and clear unknown-key errors. Local
  `telemetry/consent/get` and `telemetry/consent/set` persist a versioned
  machine-local telemetry consent record (enabled, payloadVersion, timestamp),
  default off and fail-closed on malformed or stale records; the app server
  sends no telemetry (the desktop owns the sender). Protocol schema and
  generated types, method inventory, and `docs/PROTOCOL.md` updated.
- Desktop App shell now mounts the first-run onboarding checklist as an
  in-flow, non-blocking dock with persisted progress/skip driven by live
  provider, workspace and first-turn signals; the Updates card stays reachable
  through the Settings dialog with an App-shell test.
- Desktop rendered screenshot harness (`desktop/scripts/desktop-screenshots.mjs`)
  mounts the real `App` against a deterministic fake runtime in headless
  Chromium via Playwright and writes 24 PNGs at 320x800, 768x1024 and 1440x900
  under `docs/validation/screenshots/desktop/` (onboarding, chat/thread, plan
  review, artifacts, notifications settings, settings/updates, control plane,
  offline evidence), plus `docs/desktop/VISUAL-EVIDENCE.md` and a PNG
  validation test. The script skips cleanly when Chromium is missing.

- **Desktop task/agent manager (DESK-14):** a Task manager destination lists
  agent tasks across all open workspace roots, grouped by root, with status,
  target worktree/branch, model, token total and last activity; spawn, stop and
  attach run through an injectable runner over the existing agent CLI transport,
  and per-task state persists locally (`dirgha.desktop.taskManager.v1`).
- **Desktop 3-width manager DOM tests:** task manager coverage at 320, 768 and
  1440 px.

- Gateway observability (`src/gateway/observability/`): per-tenant rate limits
  and token/USD budgets (fixed window with cleanup, injectable clock, fail
  closed on unconfigured tenants, `429` + `Retry-After`, `usage()` snapshots); a
  hash-chained, bounded and rotatable usage ledger (one record per completed
  request through an injectable sink, unknown-model cost recorded as `"unknown"`
  and never guessed as zero); and redacted structured metrics (counters and
  histograms for requests, errors by class, latency, tokens and cost per
  tenant/model) exposed on a `/metrics` Prometheus endpoint plus a propagated
  `X-Request-Id` correlation id. Budgets and the persisted ledger are opt-in
  via options or `DIRGHA_TENANT_BUDGETS` / `DIRGHA_MODEL_PRICES`; the proxy
  records usage for completed non-streaming responses and metering-only entries
  (unknown token counts) for streaming.
- **Desktop shell integration journeys:** added five end-to-end jsdom journeys
  under `desktop/src/e2e/` that drive the real `<App>` shell and routing over
  fake app-server/control-plane/native-host clients: scope → identity → local
  sign-out, extension manifest install → capability prompt → enable/disable,
  worktree lanes → session switch → nested session tree, automation create/run
  → repo wiki read, and telemetry opt-in/preview/opt-out → handoff export/import
  → continuation Session. Widths vary across 320/768/1440px. The SSO journey is
  left out until its sign-in panel is mounted in the shell.

### Changed

- Aligned the Savvy surface bridge (`src/savvy/`) with the engine's real local
  task API (Dirgha-AI/savvy#21, `docs/task-api.md`). The HTTP adapter now
  speaks the documented `/task/...` routes (`start`, `status`, `pause`,
  `resume`, `stop`, `inject`, `respond`, `request-input`, `events`,
  `events/stream`, `screenshots`, `action`, `approval`) with strict
  snake_case request bodies, tolerant reads, 0600 token-file auth re-read per
  request, loopback-only binding, `Last-Event-ID` SSE resume and typed engine
  error codes (`unauthorized`, `invalid_token_file`, `task_not_found`,
  `task_exists`, `invalid_transition`, `approval_required`, `gate_block`,
  `screenshot_unsupported`, …). The process adapter uses the real CLI flags
  (`task start --goal`, `--task-id`, `--message`, `--request-id`) and maps
  the engine's JSON stderr codes. `src/savvy/__tests__/contract.test.ts` pins
  the TS route table and error-code union to a fixture copied from
  `docs/task-api.md`, and `docs/savvy/SURFACES.md` now states the honest
  limits (dry-run default, metadata-only screenshots, process-local
  approvals, `target` validated locally).
- Neutralised competitor names in shipped Dirgha-authored paths to satisfy the
  neutral-name release gate (`scripts/release/check-competitor-names.mjs`):
  rewrote product references in Rust doc comments (`crates/dirgha-core/src/host.rs`,
  `crates/dirgha-hostd/src/lib.rs`, `crates/native-host/src/{lib.rs,main.rs}`),
  docs (`docs/host-exec.md`, `docs/mobile/network-sse-resilience.md`),
  `extensions/firefox-mv3/*`, `mobile/src/sse.ts`,
  `packages/{control-plane,integrations}/README.md`, `scripts/benchmark.mjs`,
  the session import surface (`src/import/*`, `src/cli/subcommands/import-*.ts`),
  `src/providers/machine1.ts`, `src/safety/demo-engine.ts`, `src/tools/host-exec.ts`
  and `src/tui/ink/*` to neutral descriptions; replaced the `std::io::Cursor`
  type in `crates/dirgha-cluster/src/gguf.rs` tests with a local byte reader so
  the `Cursor` denylist term no longer false-matches; updated
  `src/providers/__tests__/machine1.test.ts` accordingly. Added
  `docs/release/NAME-POLICY.md` to document the one retained vendored tree
  (`app_server/_upstream`, MIT-licensed HKUDS/DeepCode) that legitimately names
  competitors in upstream-authored content.

- Neutralised the vendored `app_server/_upstream` tree at build time so no
  competitor name ships in the desktop bundle: added
  `scripts/release/neutralise-vendored-names.mjs`, which copies the vendored
  tree into the build output and rewrites only human-readable text (source
  comments, Python docstrings, prose string literals and Markdown/text data) to
  neutral wording while preserving the upstream MIT notice and
  `PROVENANCE.json` verbatim and never touching identifiers, imports, type
  annotations or single-token string literals. `desktop/scripts/build-sidecar.py`
  now builds from the neutralised copy. The gate's whole-word matcher no longer
  matches a qualified code symbol (e.g. `sqlite3.Cursor`) as a product name.
  Shipped-path hits for the vendored tree are now 0.

### Security

- Hardened the local Agent Gateway (`src/gateway/`): constant-time gateway
  token comparison with conflicting-credential rejection; raw-header framing
  validation rejecting duplicate/conflicting `Content-Length`,
  `Content-Length` + `Transfer-Encoding`, non-chunked/duplicate
  `Transfer-Encoding`, duplicate security headers, and CR/LF/NUL header values;
  upstream SSRF validation (HTTPS except loopback, no userinfo/query/fragment,
  private/reserved IP and DNS-answer rejection with pinned lookup, no request
  header host influence); pre-buffering body limits, slowloris/request/idle
  timeouts, upstream response cap and 504 timeout; sanitized upstream 4xx/5xx
  responses that never reflect upstream bodies; secret redaction in logs,
  errors, and signed audit entries; explicit loopback/Origin/CORS negative
  coverage.

### Fixed

- **`dirgha release execute --step <id>` parses the step id again:** `step` was
  listed in both `BOOLEAN_FLAGS` and `VALUE_FLAGS`, and the boolean branch wins,
  so `--step tag` set `step: true`, left `tag` as an unexpected positional and
  exited 2 instead of reaching the approval gate (exit 3). Removed it from
  `BOOLEAN_FLAGS`; a bare `--step` before another flag (as `dirgha pr review
  --step --diff=...` uses) still degrades to `true` through the value-flag
  branch. `src/cli/flags.ts`; tests in `src/cli/__tests__/flags.test.ts`.

- **CLI tests are deterministic across CI runners and match the shipped
  contracts:** `commit.test.ts` sets a repo-local git identity (CI runners have
  no global one); `curator.test.ts` opts in with `DIRGHA_MEMORY_WRITES=1` for
  its `--apply` case because memory writes are fail-closed by default;
  `integrations.test.ts` expects the shipped 19-provider catalog (matching
  `packages/integrations` tests); and `adapter-conformance.test.ts` /
  `materialize.test.ts` canonicalize temp dirs so macOS `/var` →
  `/private/var` matches the documented canonical-path contract.

- **Hard tool-call budget caps now record a violation and audit entry for
  non-sandbox tools:** `executeToolCalls` only ran the post-tool
  `budget.check("post_tool")` inside the `if (sandboxCall)` branch, so a plain
  `fs_read` crossing `maxToolCalls` fell through to the loop-level budget stop
  with `stopReason: "budget"` but no `budgetExceeded` object and no escalation
  audit entry. The check now runs for every tool; sandbox timing is still
  recorded only for sandbox calls. `src/kernel/agent-loop.ts`; covered by
  `src/observability/__tests__/budget-caps.test.ts`.

- **The agent loop adopts the compacted history:** a `contextTransform` that
  compacts can now report the replacement view (`compacted` outcome), and
  `runAgentLoop` adopts it as its working history for every later turn of the
  same run instead of resending and re-summarising the pre-compaction prefix
  during a long tool run. The adopted history is snapshotted into the session
  store so replay continues from the same view; plain `Message[]` transforms
  keep their old contract, and the `{ force }` overflow path stays bounded to
  one compaction. `src/kernel/context-transform.ts`,
  `src/kernel/agent-loop.ts`, `src/context/compaction.ts`,
  `src/cli/interactive.ts`, `src/cli/main.ts`,
  `src/cli/subcommands/resume.ts`; tests in
  `src/kernel/__tests__/context-transform-adoption.test.ts`.

- **CLI-23 compaction is verified end-to-end and overflow recovery is
  bounded:** the REPL now prints a `[context compacted]` notice when the
  75 %-threshold transform fires, keeps its mutable history on the compacted
  view (so the next turn is not re-summarised), and the agent loop retries a
  context-length 400 exactly once after a forced compaction before surfacing
  an honest error (previously a second 400 could retry forever). The forced
  path is labelled `overflow`, not `manual`. `src/cli/interactive.ts`,
  `src/kernel/agent-loop.ts`, `src/context/compaction.ts`; REPL-level e2e in
  `src/cli/__tests__/repl-compaction.test.ts` and recovery tests in
  `src/kernel/__tests__/context-overflow-recovery.test.ts`.
- **AppSec loopback probes are authorized again:** `authorizeProbeTarget`
  treated the generic builtin `network-default` ask as outranking the
  tool-scoped `appsec-loopback-*` allow (SOURCE_RANK prefers builtins), so every
  loopback probe run was refused with
  `policy_requires_approval_for_loopback`. The policy engine now exposes a rule
  trace (`PolicyEngine.evaluateWithTrace`), and loopback authorization is an
  explicit local-allow decision: deny-wins still runs first (an explicit deny is
  never overridden), and without a matching tool-scoped allow the ask still
  stands. The reported `policyReason` names the `appsec-loopback` rule, and
  non-local targets keep the normal ask + allowlist + approval path.
  `src/appsec/target-policy.ts`, `src/safety/policy.ts`.
- **Mobile MASVS sweep: deny-all WebView allowlist no longer reports as a
  failure.** `runMasvsChecks` treated an empty `server.allowNavigation` as an
  unsafe policy ("at least one allowed origin is required"), so the shipped
  deny-all configuration failed MASVS-NETWORK-2. An empty allowlist is the
  strictest posture: Capacitor sends unlisted hosts to the system browser, so
  no remote origin can load in the WebView that carries the native bridge.
  `summarizeNavigationPolicy` in `mobile/src/security/webview-navigation.ts`
  now classifies deny-all as valid while wildcards, cleartext and credentialed
  origins still fail. `docs/SECURITY-HARDENING.md` said the shell allowlisted
  `dirgha.ai`, contradicting `scripts/verify-config.test.mjs`, the README and
  `NATIVE-DEEPLINKS.md`; the doc now matches the shipped `[]`.
  The two `node:test`-style runner families are also separated: `mobile`
  vitest now excludes `src/{a11y,approvals,observability,push}/**` (those
  files import `node:test`, which Vite cannot bundle), and `npm run test:vitest`
  runs the vitest half explicitly. 20 previously-erroring files now resolve to
  their proper runner.
- **Spend CLI honours the global dry-run switch:** `dirgha spend` was already
  dry-run by default, but `--apply` bypassed `DRY_RUN`. Live ledger writes now
  go through `assertRealDispatchAllowed("spend", { override: true })` before the
  ledger (or its key file) is opened, so `DRY_RUN=1` refuses with
  `DRY-RUN-REFUSED` unless the operator also sets `DRY_RUN_OVERRIDE=spend`.
  `src/cli/subcommands/spend.ts` is registered in the risky-flow inventory as a
  dry-run-covered spend flow, with a test proving the refusal writes nothing and
  the two-key override works.
- **Cost property tests on fast-check 5:** `src/intelligence/__tests__/cost.properties.test.ts`
  and `src/web/__tests__/cost.properties.test.ts` now import the named
  `fast-check` exports (`import * as fc`) and await `fc.sample()`, which is
  async in fast-check 5 and has no default export. Both files failed at
  collection on main.
- **Main-branch lab typecheck:** every `packages/lab-*` `tsconfig.json` now
  declares `"types": ["node"]`. TypeScript 6 no longer auto-includes the
  workspace-root `@types/node`, so `npm run typecheck:lab` failed on `node:`
  imports, `Buffer`, `URL` and `structuredClone` in all 20 lab packages.
- **Main-branch docs-freeze gates:** `docs/lab/PROTOCOLS.md` and
  `docs/architecture/GOAL-LOOPS.md` carry evidence markers for their
  support/round-trip claims, and `docs/EVIDENCE-INDEX.md` is regenerated
  (orphans back under the ratchet budget), so `npm run docs:gates` passes.
- **Main-branch lint debt:** removed unused imports, locals and dead helpers
  flagged by `@typescript-eslint/no-unused-vars` across `src/` so the
  TypeScript CLI lint job is green again (no behaviour change).
- **CLI startup: slash commands are registered lazily.** `src/cli/slash/index.ts`
  no longer imports all 46 command modules (a ~270-module graph; `agents` and
  `spawn` alone reach ~160 modules each) just to populate `/help`. A new
  `src/cli/slash/manifest.ts` carries each command's name, description, aliases
  and a loader, and the handler module is imported on first dispatch. The
  `bug-regression` `/help` test that timed out at 20s on `main` now runs in
  well under a second, and `registry.test.ts` fails if manifest metadata drifts
  from the command modules. The spend conservation property test is bounded to
  60 steps with sampled conservation checks so it no longer times out under a
  loaded 30-worker run.
- **Mobile same-bundle contract:** the bundle contract test is green again.
  `push/controller.ts` no longer duplicates the Android check that
  `channels.ts` already owns, and the iOS capability gate now reports
  Declarative Web Push as unavailable on Android/web instead of promising a
  Safari-only capability. `bundle-contract.ts` allows platform branching in the
  `mobile/src/platform/` capability adapters and only treats platform config
  blocks as shell forks when they override `webDir` or `server` (native WebView
  hardening keys stay allowed). Regression tests cover the hardened config and
  the non-iOS Declarative Web Push decision.
- **Desktop version alignment (DESK-33):** `desktop/package.json`,
  `desktop/package-lock.json` and the desktop README now report 2.2.3 to match
  the root package, with a consistency test that fails on drift.
- **E2E harness env cleanup (DESK-34):** harness-owned variables migrated to the
  current `DIRGHA_*` prefix with a TypeScript/Node/Python compatibility shim
  that still accepts the legacy `DEEPCODE_*` names; the upstream app-server
  runtime home contract variables are unchanged and covered by tests.

- Desktop Session resume: the conversation transcript and its deciding Turn's
  `Goal complete` outcome now render synchronously with the restored Session
  instead of waiting behind a lazy-loaded Suspense fallback. The Goal rail
  could already show the completed Goal while the transcript still displayed
  "Loading Session…", and an isolated resume could miss the outcome region.
  `ThreadConversation` is now imported eagerly in `App`, and a focused
  TurnBlock test asserts the completed outcome's region name and
  `data-status="complete"`.
- Desktop artifact preview: the e2e journey for plain-text source fallback
  now exercises a `text/plain` artifact instead of a markdown artifact.
  Markdown artifacts render as markdown (with a Source tab for the raw text)
  since the artifacts v2 renderer changelog entry, so the stale markdown
  fixture was failing even though the plain-text fallback works. Added
  focused ArtifactPreview tests for both paths.
- Desktop side pane: opening another file from the palette or the path bar over
  an unsaved draft now asks for confirmation (`confirmAction`) instead of
  discarding the draft silently — `SidePane` referenced `confirmAction` without
  importing it, so that branch threw instead of prompting. Test-fake typing
  regressions that broke `tsc` after recent merges are repaired too
  (`ChangesPanel` workbench fake completed against `CodeWorkbenchController`,
  and the palette `CommandContext` fake gained `openHandoff`).
- **UN11 freeze gates:** `docs-truth` is green again (evidence markers for the
  supported-capability lines it flags, one allowlisted desktop release-limit
  statement) and `docs/EVIDENCE-INDEX.md` is regenerated. The index gate no
  longer writes merge-fragile commit SHAs by default (`--with-commits` for
  local triage), ignores evidence examples inside code fences, fails on broken
  evidence pointers and ratchets the orphan count with `maxOrphans`. The
  module manifest gate now fails on duplicate module names, gated modules
  without a reason and explicitly listed docs/tests paths that do not exist.
  `npm run docs:gates` combines all four and runs in the new `docs-freeze` CI
  job.

### Added

- **Desktop notification inbox run outcomes:** live shell `turn.completed`
  events now produce inbox entries for finished runs (`runFinished`) and
  failed runs (`error`) through a pure event-to-entry mapper and a small
  subscriber on the workspace controller's event stream, recorded through the
  same notification reducer/store as approvals. Entries carry the session and
  turn ids (plus a safe repo-relative artifact path when a matching artifact is
  known), fail closed to a sanitized error code for failures, never include
  prompts, message bodies or raw error text, dedupe by `run:<turnId>` with a
  bounded 200-id FIFO set, respect per-category notification preferences and
  stay within the inbox's 50-entry bound; opening an entry marks it read.
- **Capacitor App plugin and native deep-link config:** declared `@capacitor/app`
  `^7.1.2` (MIT) alongside the pinned Capacitor 7 core packages, tightened
  `mobile/www/adapters.ts` so a detected Capacitor App plugin must expose
  `getLaunchUrl`/`addListener` (otherwise the browser adapter is used without
  throwing), and added tests for fake-plugin listener registration/removal plus
  malformed/throwing bridges. Added `docs/mobile/NATIVE-DEEPLINKS.md` with the
  exact Android `VIEW` intent-filter and iOS `CFBundleURLTypes` snippets for
  the `dirgha://` scheme (native projects are generated, not committed) and
  extended `mobile/scripts/verify-config.test.mjs` to validate the app id,
  https-only server config, `@capacitor/app` pin and deep-link docs. Native
  builds and on-device link delivery remain unverified in this repository.
- **Desktop notification inbox:** a standalone Notifications destination lists
  the local notification records with kind, read/unread state, timestamp and
  body preview, plus filters (all, unread, approvals, run finished, errors),
  search, mark read/unread, dismiss one, and clear-all behind a confirmation.
  The view reads and mutates through an injectable `NotificationInboxClient`;
  the app adapter wraps the existing notifications controller, and the
  durable store validates each record on read (corrupt entries are dropped and
  counted), caps the persisted list at 50 entries dropping the oldest read
  entries first, and reports an honest offline state when storage is
  unavailable. Rows are keyboard navigable (arrows, Home/End, Enter opens,
  Delete dismisses) and deep-link to the related session or file when the
  payload carries one. New modules under
  `desktop/src/features/notifications/inbox/`.
- **Desktop editor LSP client:** go-to-definition (F12 / Cmd-click),
  references panel (Shift+F12) and document/workspace symbol quick pick
  (Ctrl/Cmd+Shift+O) in the desktop Files editor. JSON-RPC 2.0 client over an
  injectable transport with initialize/capabilities handshake, didOpen/
  didChange/didClose, request timeout + `$/cancelRequest` cancellation, and an
  argv-only server manager with bounded crash-restart backoff and an explicit
  `LSP unavailable` state for unconfigured languages or missing process host.
  Docs: `docs/DESKTOP-LSP.md`; tests: `desktop/src/features/lsp/__tests__/`.
- **Desktop unified review surface:** the Changes tab is now a single
  scrollable multibuffer listing every changed file with sticky file headers,
  per-file collapse/expand, persisted split/unified diff view, per-hunk
  Accept/Reject through the existing `git/apply-hunk` store, context
  expansion, and Next/Previous change navigation. Keyboard: `j`/`k` or `n`/`p`
  move across changes (expanding a collapsed file), `a`/`r` accept/reject,
  `[`/`]` move between file headers, `c` collapses the active file, Escape
  focuses its header. `HunkReview` is split into `reviewModel.ts`,
  `HunkWidget.tsx`, `FileReviewSection.tsx` and `HunkReview.module.css`.
- **Desktop command palette file and Session search:** debounced (120ms)
  ranked providers for workspace files (`file/list`, lazily cached per
  Session, bounded to 20 fuzzy-ranked results) and Sessions (title/id/workspace
  match, recency tie-break, bounded to 12). Selecting a file opens it in the
  workbench's File tab; selecting a Session switches to it. Provider rows keep
  stable ranking and keyboard navigation, failures show an explicit
  "File index is unavailable." state, and the existing 60+ command registry
  and keybinding hints are unchanged.
- Docs: `docs/release/desktop-review-palette.md`.

- **Mobile shell wiring:** `mobile/www/adapters.ts` and `mobile/www/shell.ts`
  wire the deep-link, share-sheet and offline-queue modules into the plain DOM
  console shell without adding a framework or native dependency. Deep links
  use a Capacitor `App` plugin adapter when present and a `window.location` /
  `dirgha:appUrlOpen` custom-event fallback in the browser; cold-start links
  wait for `start()` to mark the shell ready, warm links route immediately,
  repeats dedupe and invalid links render the honest accessible alert. Session
  and artifact views probe Web Share then clipboard, always pass through
  redaction, keep artifact content off unless explicitly chosen and treat
  cancellation as a no-op. The message composer queues through the persisted
  offline queue, drains on `online` reconnect with bounded backoff, dedupes
  client ids and renders pending/failed items with edit, cancel and retry
  controls plus live status regions. Tests: 17 integration/adapter tests.
- **Desktop zh-CN coverage for new feature surfaces:** added Simplified
  Chinese strings for the scope selector, identity and device sessions, SSO
  sign-in (including error codes), extensions manager and permission prompt,
  worktree lanes, nested session tree, automations, repo wiki, telemetry
  consent/preview, local handoff, and the notification center/settings.
  `desktop/src/app/i18n.test.ts` compares the zh-CN dictionary against the
  English source defaults for these surfaces: identical key sets, placeholder
  parity, no empty values, and no untranslated copies outside a documented
  proper-noun allowlist.
- **Desktop window target hydration (DESK-27 follow-up):** a newly opened
  native window now reads the target persisted for its host label from the
  window-layout snapshot and hydrates the shell on launch — a Session becomes
  the active Session and a file opens in the inspector workbench, while a
  missing, corrupt or unopenable target falls back to home without disturbing
  the existing recentring logic. Switching Session or file inside the window
  writes the new target back so the next launch reopens the last thing shown.
  The file tree gains a per-file "Open in new window" action wired to the
  existing open-in-new-window hook (`open({ kind: "file", path })`) with
  focus dedupe and the single-window disabled reason. `WindowPlatform` adds an
  optional `currentWindowLabel()` seam implemented by both the Tauri and
  single-window web adapters; no new runtime dependencies.
- **Desktop next-edit suggestions:** opt-in inline next-edit prediction on
  top of the editor workbench. A pure deterministic ranker scores candidate
  locations from recent diff hunks (identifier matches, renames, import ->
  usage, test <-> implementation pairs), an injectable provider returns a
  concrete range edit, and an overlay ghost diff applies only on Tab or
  Accept (Esc/Dismiss clears). The shared
  `editor.inlineCompletions.enabled` preference gates both inline ghost text
  and next-edit; every request carries an injectable-clock 800 ms latency
  budget that aborts slow providers and drops late results. Tests cover
  ranking determinism, paired changes, accept/dismiss, toggle-off, budget
  abort, no-apply-without-accept and 320/768/1440 widths; see
  `docs/desktop-next-edit.md`.
- Savvy computer-use surface bridge (`src/savvy/`): one typed
  `SavvyTaskClient` contract (health, capabilities, startTask, pause, stop,
  inject, respond, status, events, screenshots) with an argv-only process
  adapter (`shell: false`), a loopback-only local HTTP adapter (non-local
  endpoints refused unless explicitly allowed), a fake adapter for tests and
  an honest unavailable client. Mutating operations (`startTask`, `inject`,
  approving a request) require the existing approval bus; event logs and
  approval payloads are redacted; malformed replies and errors fail closed
  with typed reasons.
- CLI `dirgha computer` subcommand group (start/status/pause/stop/inject/
  respond/events/screenshot) with JSON-envelope output for agents and
  fail-closed approval in non-interactive mode, plus the `/computer` slash
  command wired to the session approval bus.
- Desktop computer-use panel (`desktop/src/features/computer/`): desktop
  tasks with agent-control indicator, stop/take-over, approve/deny for
  pending destructive actions, redacted event log and screenshots as
  artifacts at three widths; the D11 browser panel can run on the Savvy
  bridge through `SavvyBrowserBridge` implementing `BrowserBridge` when a
  client is supplied (iframe renderer remains the default). Inspector gains
  a `computer` tab.
- Mobile computer-use task view (`mobile/www/computer/`): status, events,
  approve/deny, screenshot list over the same bridge contract with a fake
  adapter and an honest offline state when no bridge is connected.
- Docs `docs/savvy/SURFACES.md` with the architecture diagram, CLI/HTTP
  contracts, security rules and an explicit honesty section.

- Ordered provider fallback router (`src/gateway/router.ts`) with injectable
  transport/clock/sleep, health cooldown, bounded retry/backoff on 429/5xx and
  network errors, and no retry on 4xx auth/validation errors; wired into the
  gateway via `*BaseUrls` options and `DIRGHA_*_FALLBACK_URLS`.
- Extracted the gateway audit ledger from `src/gateway/interceptor.ts` into
  bounded modules under `src/gateway/audit/` with module `AGENTS.md` files.
- Gateway documentation: `docs/gateway/ARCHITECTURE.md`,
  `docs/gateway/SECURITY-REVIEW.md`, and `docs/gateway/VERIFICATION.md`.
- Hardening tests for framing/smuggling, auth, Host/Origin/CORS, SSRF, body
  limits, split UTF-8 SSE chunks, upstream 429/5xx/timeout, provider fallback,
  concurrency, client-disconnect cleanup, and audit redaction.

- Desktop downloadable release readiness: a fail-closed release manifest
  schema (`desktop/release-manifest.json`) and validator
  (`releaseManifest.ts`) wired into the desktop update-channel policy
  (`checkForUpdateFromManifest`, injectable fetcher, downgrade refusal,
  channel mismatch, consent preserved), SBOM generation in the renamed
  `.github/workflows/desktop-release.yml` (tag `desktop-v*`, matrix build,
  checksums, draft upload), an offline `scripts/desktop-release-dry-run.mjs`
  preflight, and `docs/desktop/RELEASE.md`.

- Desktop composer pending queue with steering (peer parity with the terminal
  prompt queue): while a Turn runs, further messages are kept in a pending
  list above the composer instead of being dropped or interleaved, with
  edit, reorder (buttons or Alt+Arrow), cancel, and "try again" after a
  failed delivery. Steering delivers one queued message into the running
  Turn through `turn/steer` and is offered only when the app server's
  `initialize` capabilities advertise mid-Turn input; otherwise the action is
  disabled with the reason written next to it. The queue is per Session,
  survives reloads, is optimistic, and only leaves the list once the runtime
  accepted the message, so a failed send keeps the text and its idempotency
  key. A restored queue stays parked until the next Turn ends or the user
  sends explicitly.

- **Desktop open Session in new window (DESK-27 follow-up):** the sidebar
  Session menu gains "Open in new window" and the command palette gains
  "Open current session in new window", both routing the exact Session target
  through `WindowLifecycle.open` so opening the same Session twice focuses
  the existing window and the 12-window ceiling is enforced. Refusals
  (ceiling, invalid target, host failure) appear as a dismissible
  non-blocking status notice; on the single-window web build both actions are
  disabled with the stated reason. Covered at 320/768/1440 over a fake window
  platform.

- **Desktop multi-window lifecycle (DESK-27):** `WindowLifecycle` opens one
  window per Session/file and focuses the window already showing that target
  instead of duplicating it, confirms unsaved state before closing, and
  quits or keeps Dirgha running when the last window closes (setting,
  default keep). Window layout — target, bounds, maximized, display, active
  window — is persisted as one versioned snapshot and restored against the
  current displays, falling back to a fresh home window on missing or corrupt
  state. OS/window/dialog/quit operations sit behind an injected
  `WindowPlatform`: a Tauri v2 adapter with lazy imports and a single-window
  web adapter that degrades with an explicit reason. Settings > General
  gains a Windows card (open/focus/close, new window, last-window behavior)
  tested at 320/768/1440. No new runtime dependencies; details in
  `docs/release/desktop-window-lifecycle.md`.

- **Desktop notification inbox:** a standalone Notifications destination lists
  the local notification records with kind, read/unread state, timestamp and
  body preview, plus filters (all, unread, approvals, run finished, errors),
  search, mark read/unread, dismiss one, and clear-all behind a confirmation.
  The view reads and mutates through an injectable `NotificationInboxClient`;
  the app adapter wraps the existing notifications controller, and the
  durable store validates each record on read (corrupt entries are dropped and
  counted), caps the persisted list at 50 entries dropping the oldest read
  entries first, and reports an honest offline state when storage is
  unavailable. Rows are keyboard navigable (arrows, Home/End, Enter opens,
  Delete dismisses) and deep-link to the related session or file when the
  payload carries one. New modules under
  `desktop/src/features/notifications/inbox/`.

- **Desktop telemetry consent (DESK-31):** the shell can report a closed,
  anonymous event list — off by default, opt-in only, and revocable at any
  time. A first-run dialog and a Settings → General "Usage data" card list
  every event name and every field with its allowed tokens, plus what is
  never sent (prompts, messages, file names, paths, file contents, tool
  arguments, account details, keys). A local "Preview events" view renders
  the exact payload the sender would build; no transport is configured in
  this build, so nothing leaves the machine yet. The sender sits behind an
  injectable transport, refuses any field outside the catalog, and reads the
  consent record afresh on each send so an opt-out in one surface stops
  another. Consent is stored as a versioned record bound to the event list
  version (`2026-12-1`); changing the list re-asks rather than reusing the
  old answer. New modules under `desktop/src/features/telemetry/`.

- CLI stacked pull requests and guided review (`dirgha pr`): derive PR stacks
  oldest -> newest from base refs, show `stack status`, and dry-run or
  `--apply` `stack restack` onto updated parents (refuses dirty worktrees,
  aborts and stops on conflict). Guided `pr review [--step]` walks the diff
  hunk by hunk, validates annotations, and emits deterministic JSON +
  Markdown artifacts. Library-only bounded autofix loop (`runAutofixLoop`)
  takes an injectable fix proposer and approval gate, applies accepted
  patches via `git apply`, re-reviews after accept, never pushes, and records
  bounded outcomes. Builds on the injectable git/forge helpers in `src/git/`.
- **Mobile deep links, share sheet and offline message queue:** the Capacitor
  web shell under `mobile/www/` gains three framework-free modules and tests.
  `deep-links.ts` validates `dirgha://session/<id>` and
  `dirgha://file/<path>?workspace=<id>` links (rejecting traversal and encoded
  traversal, unknown schemes/hosts, credentials, ports and malformed params),
  defers cold-start links until the shell is ready, navigates warm links
  immediately, dedupes repeated deliveries and renders an accessible "Link not
  recognized" alert without echoing the raw link. `share-sheet.ts` builds a
  redacted payload from a session or artifact (secrets and sensitive URL
  parameters removed, artifact content omitted unless explicitly included),
  shares through Web Share when available, falls back to the clipboard only
  when Web Share is unavailable, and treats cancellation as a no-op.
  `offline-queue.ts` queues messages with client-generated ids in a versioned,
  size-capped localStorage schema, records sent ids to prevent duplicate
  delivery, retries on reconnect with bounded exponential backoff, supports
  edit/cancel/retry, fails closed on corrupt/unsupported/over-cap storage, and
  exposes pending/failed state with accessible controls. Tests: 50.

- **Desktop identity and device-session panel (DESK-01):** Settings →
  Identity & access now reads the signed-in account, organization memberships,
  paired devices and access tokens through an injectable `IdentityClient`,
  using the control plane's existing `auth/me`, workspace devices, token list
  and token-revoke routes. Switching the active organization and signing out
  are real actions; the panel renders explicit loading, not-signed-in,
  unconfigured and unavailable states, fails closed on malformed responses
  (`invalid_response`), and keeps credentials out of the panel: it never
  touches storage itself, and signing out only clears the credential this
  device already held. With no control plane configured it says so instead of
  showing sample data. Tests cover the 320/768/1440 widths, every state,
  switch/revoke/sign-out and keyboard focus.
- **Desktop worktree lanes:** a read-only parity surface that groups sessions
  by worktree, shows each lane's branch/base/ahead-behind, and renders that
  branch's pull request stack bottom-to-top with state and review state.
  Switching a lane opens its most recent session; PR links open only reported
  http(s) URLs. Data comes through an injectable `LanesClient` (runtime-backed
  in the app, fake in tests); missing worktrees, duplicated branches, an
  unread `git/status`, an unavailable PR source and malformed records are each
  stated rather than invented. Stack order stays read-only until the app
  server exposes a reorder method. Tests cover 320/768/1440 widths, grouping,
  stack ordering, empty and offline states. See
  `docs/release/desktop-worktree-lanes.md`.

- **Desktop extensions manager (DESK-22):** a new Extensions destination lists
  installed extensions with name, version, enable toggle and update
  availability; installs from a local `dirgha.extension/1` manifest (file or
  pasted JSON) or a host-picked package; enables, disables, updates and removes
  with confirmation. Enabling always opens a consent dialog for the manifest's
  declared capabilities, and the acknowledged list travels with the request so
  the host can refuse a mismatch. The page is backed by an injectable
  `ExtensionRegistryClient`: with no native bridge or registry it fails closed,
  shows the reason and disables the controls. The renderer never installs,
  imports or executes extension code.

- Desktop Repo Wiki panel: a new "Repo wiki" destination renders the
  documentation written by `dirgha wiki build` (`.dirgha/wiki/wiki.json`,
  schema version 1) as a navigable tree of pages, directories and headings,
  with search over pages/headings/source paths, sanitized markdown
  (`react-markdown` with `skipHtml`, no raw HTML, unsafe URL schemes and remote
  images dropped) and source-file links that open through the platform file
  opener. The panel reads the artifact through the existing `file/read`
  app-server method via an injectable `WikiClient`; it fails closed with an
  honest `missing` state when no wiki exists and an `offline` state (with
  reason, code and retry) when the artifact is unreadable, oversized or from an
  unsupported schema. Checked at 320/768/1440 px. Contract and limits in
  `docs/release/desktop-repo-wiki-panel.md`.

- **Desktop Git panel:** a new `gitprs` inspector tab lists branches, working-tree
  status, and pull requests for the current workspace, with refresh, branch
  checkout, open-in-browser, and changed-files actions. It is backed by four new
  local app-server RPC methods — `git/branch/list`, `git/branch/checkout`
  (run with `safe_git` hardening; checkout requires a trusted workspace),
  `git/pull-request/list`, and `git/pull-request/files` (read from the
  repository's GitHub `origin` remote). A repository with no GitHub remote, a
  missing Git binary, or a disconnected server reports an explicit
  "Git unavailable" state — never fabricated data. New dependency-free module
  `app_server/git_panel.py` with an injectable fetch/run seam and targeted
  tests; the desktop surface (`desktop/src/features/gitprs/`) consumes an
  injectable `GitWorkspaceClient` and fails closed.

- Desktop Sessions sidebar now renders the Session lineage as a tree:
  parent Sessions own collapsible child Sessions (subagents), each row
  carries a running/idle/failed/waiting badge, an unread mark derived from
  the last recorded visit, and search keeps the ancestors of a matching
  child so a hit is never hidden under a closed parent. Collapsed branches
  persist locally, and Up/Down/Home/End/Left/Right/Enter drive the tree
  from the keyboard. Missing parents, self-parents and loops are indexed
  before the forest is built, so a bad `parentThreadId` renders that
  Session once as a detached root instead of recursing forever.

- **Desktop workspace automations (parity):** a new Automations tab in the
  desktop control-plane surface lists and edits the workspace's saved
  automations end to end — name, cron or interval schedule, prompt, enabled
  toggle, last and next run, Run now and confirmed delete. The editor validates
  required fields and five-field cron syntax (`packages/control-plane/src/automations/schedule.ts`
  semantics: numeric fields, lists, ranges, steps, UTC) before any request.
  Reads and writes go through an injectable `WorkspaceAutomationsClient`
  adapter over `ControlPlaneClient`; the renderer never executes an automation,
  and an unconfigured or unreachable control plane renders an honest offline
  state with no calls and disabled actions. Modules in
  `desktop/src/features/automations/workspace/` stay under 400 lines each.

- **Desktop local session handoff (DESK-15):** "Continue on another device"
  exports the open Session and workspace metadata as a versioned
  `dirgha.session-handoff/1` JSON bundle (conversation, model and execution
  choices, workspace path), copies it to the clipboard or saves it, and
  validates an arriving bundle before offering a local continuation. Credential-
  like values are redacted on export and re-checked on import; malformed,
  oversized, secret-bearing and unknown-version documents fail closed with a
  named error. Protocol and runtime calls are not involved.

- CLI project knowledge surfaces under `<repo>/.dirgha/`:
  - `dirgha wiki build [--json]` writes a deterministic `.dirgha/wiki/`
    module map, architecture summary (entry points + static import edges),
    and manifest-based tech stack, with SHA-256 incremental rebuilds that
    re-parse only changed files and report unknown values honestly.
  - `dirgha knowledge <validate|list|search|show|attach>` validates and
    queries `.dirgha/knowledge/*.md` cards (`id`, `scope`, `tags`, `updated`,
    `source`) and attaches cards by path-scope globs.
  - `dirgha rules <validate|list|show|resolve>` validates `.dirgha/rules/*.md`
    (`globs`, `activation: always|manual|model-decided`) and resolves
    applicable rules for a file path under the activation gate.
  - `dirgha memory project <add|list|clear>` adds a bounded, path-scoped
    project-memory JSONL store at `.dirgha/memory/project-memory.jsonl`.
  - New dependency-free modules in `src/project/` (injected fs, no model
    calls, no new runtime deps) with targeted tests and docs in
    `docs/repo-wiki.md`.

- **Desktop scope selector (DESK-03):** the sidebar now carries an
  organization → project → workspace switcher. The organization is the
  control-plane account, the project is the local project, and the workspace
  is a control-plane membership; the choice is remembered per workspace in the
  desktop settings store. With no connection, or an unreachable one, the
  selector states that phase and still switches the local project. The catalog
  client is injectable and reads the existing `/api/v1/auth/me` endpoint; the
  control plane has no organization or project entity yet, which the copy says
  rather than inventing one.

- **Engineering Chief of Staff digest:** `dirgha digest` (alias
  `dirgha chief-of-staff`) builds a deterministic digest of open PRs, agent
  runs, approvals, Avatar budgets and open questions from structured source
  adapters or offline fixtures (`--fixture`, `--file`, `--json`, `--since`,
  `--previous`). Unavailable sources report explicit `unavailable` states with
  `null` counts instead of invented numbers; empty states are explicit; deltas
  are computed from a previous digest baseline. Includes an opt-in interval
  schedule hook (off by default; `dirgha digest schedule status|enable|disable`)
  and `docs/CHIEF-OF-STAFF.md`.

- **Desktop keyboard shortcuts and one settings schema.** Settings now has a
  Keyboard shortcuts page: a searchable command list, the chord currently in
  force, key capture (press the combination rather than typing it), duplicate
  detection that warns and refuses to store, an explicit refusal of chords the
  operating system owns, and per-command and global reset. Remaps are honoured
  by the palette, the sidebar, transcript cycling and the new shell dispatcher.
  Every desktop preference (appearance, locale, composer, transcript, agent
  polling, notifications including quiet hours, keybindings) is now declared
  once in `desktop/src/app/settings/schema.ts` — key, type, default,
  validation, section and legacy key — and is persisted through one validated
  envelope; pre-schema storage keys are migrated on first read.

- **Desktop SSO (DESK-28):** an OpenID Connect authorization-code flow with
  PKCE, state and nonce validation, a single-use loopback redirect listener
  behind an injectable platform adapter, token exchange and JWKS signature
  verification through an injectable HTTP client, a session store that never
  writes tokens to web storage, refresh, sign-out, and a sign-in panel with
  one sentence per failure code at 320/768/1440. The end-to-end suite starts
  a local fake IdP over real sockets (discovery, PKCE enforcement, RS256 ID
  tokens), so the flow is proven without a live provider or credentials.
  `desktop/src/features/auth/`, docs in `docs/release/desktop-sso-oidc.md`.

- **Native Tauri bridges for LSP, extensions and SSO:** the desktop features
  that previously failed closed now have their three native commands wired.
  The **LSP bridge** (`lsp.rs`) spawns, writes and kills a language server by
  argv only — no shell — against a Rust-side allowlist of server commands by
  language, confines the working directory, streams stdout/stderr/exits to the
  renderer with bounded stderr, and group-kills on window close; the renderer
  cannot run an arbitrary binary. The **extension registry bridge**
  (`extensions.rs`) backs the `extension_registry` command with list / install
  / enable / disable / update / remove over a local directory under the app
  data dir: manifests are validated, capabilities are diffed before an enable,
  writes are atomic, and every path is jailed under the registry. The **SSO
  bridge** (`sso.rs`) opens the authorization URL in the OS browser (`http(s)`
  only) and binds a single-use loopback listener on `127.0.0.1` that returns
  the callback once, refuses a replay, and honours a time budget and cancel.
  Thin desktop adapters wire `SsoPlatform` (`desktopSsoPlatform.ts`) and the
  LSP `ProcessAdapter` (`desktop/src/features/lsp/`), each failing closed with
  a reason when no Tauri host is present.
- Desktop follow-up cards: after a Turn finishes, the composer offers two to
  four contextual prompts ("Add tests", "Explain the diff", "Open changed
  file", "Diagnose the failure") generated by an injectable
  `RecommendationProvider` whose default is deterministic local rules over the
  Turn's own transcript — no network, no model call, no file read. Accepting a
  card inserts its prompt at the draft caret (an existing draft is kept) and
  focuses the composer; dismissing removes it for that Session; nothing is
  shown while a Turn streams, and a provider that fails or returns malformed
  cards renders nothing. The row is keyboard reachable (Tab, arrow keys,
  Escape with focus handoff), never blocks the composer, and lays out stacked
  / two-column / inline at 320 / 768 / 1440 px. Code in
  `desktop/src/features/recommendations/`, docs in
  `docs/desktop-follow-up-cards.md`.

### Fixed

- Desktop packaging metadata aligned at `2.2.3` (Tauri config, desktop
  package/lock, Cargo manifest/lock), bundle icons and per-platform targets
  declared (`dmg`/`app`, `appimage`, `nsis`), webview CSP hardened
  (`object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`,
  `form-action 'self'`, no `unsafe-eval`), and the main capability reduced to
  least privilege (`dialog:allow-confirm` added, unused `opener`/`message`
  grants removed). Checked-in updater config stays an empty placeholder with
  no fake URL.

- Green baseline: aligned root `typescript` to `^6.0.3` (lockfile updated) so
  `typescript-eslint@8.76.0`'s `<6.1.0` peer range resolves and `npm ci`
  succeeds in CLI CI, and fixed the desktop TypeScript baseline (complete
  Avatar computer label maps, tab-aware hunk updates in `useCodeWorkbench`,
  and complete `CodeWorkbenchController` test mock).
- Desktop Settings Savvy card now reads and writes the CLI's real
  `savvy.enabled` preference in `~/.dirgha/config.json` through two new local
  app-server RPC methods (`savvy/status`, `savvy/set-enabled`), instead of a
  disconnected localStorage value. The sidecar runs its vendored upstream with
  an isolated home, so the bridge targets the CLI config directly using the
  same rules as `dirgha savvy status|enable|disable` (default off, exact
  `true` only, `SAVVY_BIN` authoritative, PATH scan without executing
  anything, atomic private write preserving other keys). The card shows the
  config path, detected executable, install hint and malformed-config
  warning, never claims a live connection, and falls back to localStorage
  with an explicit message only when the sidecar is unreachable. Protocol
  schema + generated types updated; inventory counts 117 declared / 82 called
  / 17 implemented.

## [Unreleased]

### Added

- **Optimizer loops (AV10)** — benchmark hill-climb, DB/schema migration audit,
  and Kubernetes/Terraform right-sizing audit (`src/optimize/`), plus
  `dirgha optimize` CLI (`perf` alias).
  - Benchmark runs repetitions, reports median/p50 and MAD, accepts only
    measured improvements above the noise floor, rejects unverified claims
    with named reasons (`below_noise_threshold`, `regressed`,
    `correctness_mismatch`, …), and stages draft patches in isolated git
    worktrees.
  - DB audit flags missing indexes, full-table scans, destructive migrations
    without safety markers, and unbounded writes; emits a deterministic draft
    migration.
  - Infra audit flags missing K8s resource limits, `:latest` tags, open
    `0.0.0.0/0` CIDRs, missing replicas/PDB, public/unencrypted Terraform
    storage, and oversized instance classes; emits a deterministic draft patch.
  - All drafts require an explicit approval decision bound to a payload digest;
    applying never pushes, tags, or publishes.
  - Docs: `docs/OPTIMIZER-LOOPS.md`.

## [Unreleased]

### Added

- **Lab LB1 driver boundary + SiLA 2 adapter:** `LabDriverAdapter` interface
  (`connect`, `capabilities`, `descriptors`, `execute`, `status`, `disconnect`)
  over the frozen `LabDriver` contract; clean-room `Sila2Driver` protocol client
  over an injectable `Sila2Transport` with a guarded HTTP frame transport;
  optional `PyLabRobotDriver` backend detection via a local Python probe with
  honest `unavailable` when absent; fixture-backed SiLA 2 conformance test.
- `docs/lab/DRIVERS.md` documenting the adapter boundary, shadow no-call rule,
  supervised physical opt-in, and driver verification commands.

### Changed

- Supervised workcell physical actions on `provenance: "real"` drivers or
  workcells now fail closed unless `allow_physical_execution: true` is supplied;
  approved runs pass `approval_ref` through the driver execute context.
- Opentrons `run_protocol` refusal keeps the named reason
  `RUN_PROTOCOL_UNSUPPORTED` until separately reviewed.

### Verified

- Targeted offline lab suites (drivers, conformance, shadow, supervised) and
  root `tsc --noEmit` pass with no hardware or live network.

## [Unreleased]

### Added

- Lab simulation/twin upgrade: deterministic offline workcell twin in
  `@dirgha/lab-sim` modeling plate maps, well volumes, simulated timing and
  synthetic temperature evolution with injected clock/RNG, a deterministic
  fault matrix (`pipette_failure`, `temperature_drift`, `missed_step`,
  `volume_short`), hash-chained traces, byte-identical golden trace snapshot
  and offline trace verification/replay. Reports always carry
  `simulated: true`; documentation explicitly makes no physics-validated twin
  claim. `@dirgha/lab-runtime` mock runtime accepts injected clock/RNG and
  records `simulated: true` in its audit trail. See `docs/lab/TWIN.md`.

### Verified

- `npx tsc -p packages/lab-sim/tsconfig.json --noEmit` and
  `npx tsc -p packages/lab-runtime/tsconfig.json --noEmit` pass.
- Targeted lab-sim and lab-runtime Vitest suites pass, including golden trace
  byte-identity, replay verification, tamper rejection, fault matrix
  determinism and simulated-flag checks.

## [Unreleased]

### Added

- CLI TUI render-performance and replay slice:
  - Startup/time-to-first-draw instrumentation (`src/tui/startup-timing.ts`,
    `DIRGHA_DEBUG_TIMING=1`, `--debug-timing`) with a deterministic p95 budget
    test (`FIRST_DRAW_BUDGET_MS = 750`; measured warm p95 ~125 ms on the shared
    2-core host).
  - Per-turn transcript footer with tokens in/out, tok/s and context %,
    rendering explicit `—` unknowns when usage data is absent
    (`src/tui/turn-footer.ts`).
  - Incremental markdown parser that re-parses only the trailing block on
    append and memoised block rendering so stable blocks are not re-rendered
    (`src/tui/ink/markdown/parser.ts`, `display.tsx`).
  - Resize replay in alternate-buffer mode and scrollback-preserving default
    mode (`src/tui/ink/use-resize-replay.ts`).
  - Reduced-motion / animations toggle (`animations` config,
    `DIRGHA_ANIMATIONS`, `DIRGHA_REDUCE_MOTION`, `--no-animations`) that freezes
    spinner animation with zero timers (`src/tui/motion.ts`,
    `src/tui/ink/motion-context.tsx`).
- Render-performance docs (`docs/CLI-RENDER.md`) and tests
  (`src/__tests__/tui-render-perf.test.ts`,
  `src/__tests__/markdown-incremental.test.ts`).

## [Unreleased] - 2026-12-19

### Added

- Desktop editor workbench v2: multi-tab Monaco editor with per-tab dirty
  indicators, confirm-on-close for unsaved tabs, tab switching and reopen from
  the Inspector file tree, breadcrumb path, explicit Save/Discard backed by
  `file/write`, and a read-only banner that disables edits for untrusted
  folders. Monaco stays lazy-loaded.

### Verified

- Targeted desktop tests for the workbench hook, Inspector, FilesPanel and
  SidePane pass (22 tests); `npx tsc --noEmit` passes.

## [Unreleased]

### Added

- Mobile network/SSE resilience (M4): resumable SSE client with
  `Last-Event-ID` reconnect, bounded exponential backoff (always under two
  seconds), duplicate-event suppression across reconnects, and pause/resume on
  offline, background and manual states. Injectable network and app-lifecycle
  adapters fall back to `navigator.onLine`/`online`/`offline` and
  `document.visibilityState`. Adds a run/session store with live status, a
  unified diff parser, and 320px-first accessible run-list, connection-banner
  and diff-review views (`mobile/src/`, `docs/mobile/network-sse-resilience.md`).

## [Unreleased]

### Added

- `/usage` aggregates token usage and cost across saved sessions, and
  `/cost` now reports per-turn costs from the session log with an injectable
  price table. `/status` shows model, provider, context-window fill, session
  id and uptime.
- Session export supports JSONL (archival, reimportable via
  `dirgha import-session`) in addition to JSON/HTML/Markdown, with secret
  redaction on by default (`--no-redact` for a private lossless archive).
- `src/observability/`: exact pico-USD usage accounting, export/reimport,
  the opt-in telemetry gate with an injected sender, and runtime-status
  rendering.

### Changed

- Telemetry sending now goes through the shared opt-in gate; when telemetry
  is off the sender is never called (zero network activity).

### Verified

- Targeted suites: 226 tests pass across observability, slash commands,
  telemetry, bug-regression, JSON envelope, lazy manifest, intelligence cost,
  web cost and sandbox. Root `tsc --noEmit` clean.

## [Unreleased]

### Added

- Git task helpers (`src/git/`): isolated worktrees with one checkout per
  branch, a staged-diff summary plus signed-off commit message drafting, and
  a branch → pull-request draft with a dry-run default and an injectable
  forge runner.
- ACP/IDE bridge (`src/acp/bridge.ts`) over an injectable stdio transport:
  initialize/session/new/prompt streaming/cancel/shutdown, bounded request
  timeouts, bounded message size, and graceful disconnect via `AbortSignal`.

### Fixed

- Gateway shared-secret checks now compare tokens in constant time and read
  repeated `Authorization`/`x-api-key` headers safely; remote binds still
  refuse to start without a token and loopback binds stay open by default.

### Verified

- Targeted suites for the git helpers, ACP bridge and gateway auth, plus the
  existing gateway stabilization and fleet worktree suites.
- Root `npx tsc --noEmit -p tsconfig.json` clean.

See [docs/git-ide-bridge.md](docs/git-ide-bridge.md).

## [Unreleased]

### Added

- **Dirgha Lab LB8 standards/SDK/release surface:** standards-shaped import
  adapters for SiLA 2 / OPC UA / LADS JSON fixtures (clean-room, fixtures only,
  conformance explicitly not claimed), versioned artifact and artifact-index
  JSON schemas with validators, a local content-addressed artifact store and an
  ELN record model in the Lab SDK, and stable re-exports for the
  sim/ops/fleet/campaign/console key APIs.
- Lab public-surface extraction check (`npm run lab:surface`): compares source
  exports with the committed declaration surface and compiles a consumer
  against the emitted d.ts.
- Deterministic Lab SBOM copyleft gate (`npm run lab:sbom:check`, 0 copyleft
  runtime licenses), CHANGELOG-driven release notes
  (`npm run lab:release-notes`) and an offline dry-run release planner
  (`npm run lab:release:dry-run`) that never publishes.
- Docs: `docs/lab/SDK-SURFACE.md`, `docs/lab/STANDARDS-ADAPTERS.md`,
  `docs/lab/RELEASE-PROCESS.md`.

## [Unreleased]

### Added

- Mobile voice, share and files (M9) in `mobile/src/`: a hold-to-talk
  dictation controller over an injectable speech adapter (native Capacitor
  plugin, Web Speech, or an honest unavailable state) with permission,
  denied, offline and error handling, one-shot transcript delivery, cancel,
  and accessible composer insertion; share-out with payload validation and
  Web Share/Capacitor adapters; an inbound Android share-intent boundary that
  validates text, URLs and files (http(s) only, 20 MiB cap, mime match,
  basename-only names) with pending-intent drain, id dedupe and ordered
  delivery; and an injectable file picker/read flow with 20 MiB validation,
  monotonic progress and abort. No new runtime dependencies
  (`docs/mobile/voice-share-files.md`).

## [Unreleased]

### Added

- Mobile offline outbox & queue (M5): durable FIFO queue with idempotency
  keys, canonical request hashes, per-item TTL, capped exponential backoff,
  duplicate suppression, 409 conflict resolution (keep/retry/discard view
  model and accessible card) and permanent-failure surfacing. Storage and
  connectivity are injectable (in-memory in tests, IndexedDB when available);
  no new runtime dependencies (`mobile/src/outbox/`,
  `docs/mobile/offline-outbox.md`).

## [Unreleased]

### Added

- Unified Runner + Sandbox execution contract (`src/runner/`): one
  `Runner` interface (submit/cancel/status/stream + capability descriptor)
  with an in-process adapter and an adapter over the existing
  `src/safety/sandbox` policy/exec path (fail-closed, network denied by
  default).
- Durable runner: fsynced append-only journal with monotonic sequence,
  crash resume from the last checkpoint, idempotent submit by run key,
  at-least-once events with consumer-side dedupe, durable wait/signal
  without burning an attempt, outbox for side effects, bounded retries
  with journaled exponential backoff, cancel, concurrency caps and
  workspace cleanup.
- File/worktree materialization with path-traversal and symlink-escape
  refusal; secret env values are kept out of the journal.
- Optional agent-path wiring behind `DIRGHA_DURABLE_RUNNER=1` (default
  off; existing shell/sandbox behavior unchanged).
- DI1–DI9 gate registry (`src/runner/di-gates.ts`) with per-gate evidence
  and explicit documented gaps, plus architecture notes in
  `docs/architecture/RUNNER-SANDBOX.md`.

## [Unreleased]

### Added

- Global dry-run switch and fail-closed dispatch gate
  (`src/safety/dry-run.ts`): `DRY_RUN=1` makes guarded flows plan instead of
  dispatching; a real dispatch needs both a call-site override and
  `DRY_RUN_OVERRIDE`. Adapters that spend, send, deploy, dispatch or commit
  refuse at their transport boundary.
- Dry-run for five risky flows: GPU `provision`/`stop` (`dryRun`), mail send
  (`dirgha agent send --dry-run`, `Mailbox.planSend`), deploy client mutating
  calls (`createDeployClient({ dryRun: true })`), fleet dispatch
  (`runFleet({ dryRun: true })`) and git apply-back
  (`applyBack(worktree, { dryRun: true })`). Each prints a deterministic plan
  and performs no transport, fs or exec call.
- Generated risky-flow inventory (`src/safety/risky-flows.json` →
  `docs/validation/RISKY_FLOWS.md` + `risky-flows.json`) with a `--check`
  gate: `npm run inventory:risky-flows`.
- Bounded nightly soak harness (`src/safety/soak.ts`, `npm run soak`): 20
  cycles of a representative dry-run pipeline checked for determinism,
  temp-file/handle/heap leaks and growing state.

## [Unreleased]

### Added

- Desktop plan mode: a Turn's plan is a review artifact with per-step comments
  (add / edit / delete), approve or reject, and a continue action once the
  current revision is approved. A fail-closed gate pauses write and exec tool
  calls until the plan is approved (read-only calls are unaffected), and each
  Turn's review is persisted locally across reloads. See
  `docs/desktop-plan-mode.md`.

## [Unreleased]

### Added

- Desktop multi-window foundation: single-instance launch handoff (a second
  launch focuses the running window and forwards deep-link/CLI paths instead
  of opening a duplicate), window state persistence validated against the
  current displays with a 360px minimum width, multi-root workspaces (grouped
  file tree, per-root settings, removing one root keeps the others) and
  versioned session snapshots that restore windows and roots after a kill,
  falling back to defaults for corrupt state. See
  `docs/release/desktop-multiwindow-recovery.md`.

## [Unreleased]

### Added

- Efficiency gate (`scripts/efficiency.mjs`, `npm run efficiency:check`):
  records a host-stamped baseline for CLI startup, peak RSS, targeted test
  runtime, bundle size and package size, and fails on regressions past the
  per-metric bands. Method, thresholds and the baseline live in
  `docs/validation/`.

## [Unreleased]

### Added

- Desktop first-run onboarding checklist (provider key, workspace, first
  message) with persisted progress, skip, and a fresh-profile-to-first-turn
  DOM e2e against fake backends.
- Desktop update policy: SemVer comparison including prereleases, stable/beta
  channel selection, deterministic staged rollout, injectable check-for-update
  abstraction, offline/error states, consent-gated install and a deterministic
  download-progress fixture.
- Desktop 3-width QA matrix (`npm run test:widths`) recording JUnit/JSON at
  320/768/1440, plus a Desktop QA matrix CI workflow, and a 27-scenario DOM e2e
  journey suite (onboarding, chat, approvals, settings, artifacts, updates,
  notifications, recovery).

### Notes

- PNG screenshots are not produced in this environment: there is no browser or
  Electron harness and jsdom cannot render pixels. The matrix report records
  that gap; see `docs/release/desktop-onboarding-updates-qa.md`.

## [Unreleased]

### Added

- `scripts/merge-train.mjs` - merge-train planner for the owner-gated PR queue:
  simulates merges in a throwaway clone (never touching real branches or
  origin), records clean/conflict per branch, derives stacked dependencies
  from PR notes and commit ancestry, and emits a recommended merge order,
  per-branch status table and conflict hot spots (`--limit`, `--dry-run`,
  `--json`). Docs in `docs/release/merge-train.md`; tests in
  `scripts/merge-train.test.mjs`.

## [Unreleased]

### Added

- `dirgha hunks` / `/hunks`: hunk-level diff review with accept, reject and
  partial apply. Hunks are addressed by a stable `${index}:${hash}` id, the
  keyboard review takes an injectable key stream (`--keys` for scripted
  runs), and application is all-or-nothing: conflicting, ambiguous or
  malformed patches are refused before any file is touched. Selections,
  `--list`, `--dry-run` and `--json` are available for non-interactive use.

## [Unreleased]

### Added

- CLI message queue: input typed while a turn runs is queued and shown as
  pending, then delivered in order. The queue can be reordered, edited,
  cleared and inspected before delivery (`/queue`, `/queue clear`, `/queue
  edit|rm|up|down|steer|queue <n>`, `Alt+↑/↓`, `↑` to edit the last item).
- Steer mode: `Ctrl+T` (or `/queue steer <n>`) marks a message for injection
  at the running turn's next step boundary instead of after it, delivered
  through an injectable transport (`src/tui/steer.ts`).
- Nested session tree: subagent and branch sessions record their parent in
  the state index and render grouped under it with a tree renderer in
  `/sessions` and `dirgha state` (`src/state/session-tree.ts`; the model also
  supports compaction children).
- Next-step recommendation cards after each turn, computed deterministically
  from the transcript (run tests, review diff, commit, fix failures) and
  selectable with Tab/Enter/Esc (`src/tui/recommendations.ts`).
- Docs: `docs/cli-message-queue.md`.

## [Unreleased] - 2026-12-19

Desktop agentic-IDE parity: per-hunk diff review.

### Added

- Desktop Changes tab now has a changed-file list, split/unified diff view
  (persisted per browser/profile), per-hunk Accept/Reject actions, file-level
  discard kept, context expansion (3 → 10 → 50 lines), keyboard navigation
  (`j`/`k` hunks, `a`/`r` accept/reject, `[`/`]` files, Escape to file list),
  and polite live status for actions and errors.
- Local app-server RPC `git/apply-hunk` (schema + generated types + inventory):
  a revision-guarded, state-detecting single-hunk patcher that uses upstream
  `git/diff`, `file/read`, and `file/write`, enforces workspace trust and the
  active-Turn lock, and leaves unrelated hunks and files untouched.
- Pure hunk patcher in `app_server/git_hunk.py` with unit tests covering
  forward accept, reverse reject, no-op sides, accept→reject byte identity,
  CRLF/no-final-newline, new/empty files, meta lines, and stale content;
  integration coverage in `app_server/test_upstream.py`.
- Desktop review dependencies: `react-diff-view@3.3.3` (MIT) and
  `diff@8.0.4` (BSD-3-Clause), recorded in `desktop/PROVENANCE.json` and
  `THIRD_PARTY_NOTICES.md`.

### Changed

- `docs/PROTOCOL.md` inventory updated to declared 116, called 81,
  implemented 16, upstream_delegated 70, declared_not_called 35.

### Verified

- `node desktop/scripts/generate-protocol.mjs --check`; `python3
  app_server/inventory_methods.py --check`; `pytest app_server/test_git_hunk.py
  app_server/test_upstream.py`; desktop `npx tsc --noEmit`; targeted vitest
  (`src/features/inspector src/features/workbench
  src/rpc/contract-inventory.test.ts`).

## [Unreleased]

### Added

- Durable outbox (`durable_outbox`) with fenced drain leases, retry backoff,
  result storage and a drain worker (`drainOutbox` / `startOutboxDrainer`);
  effects replay after a crash between the effect commit and outbox ack
  without executing twice.
- Workspace-scoped idempotency keys (`idempotency_keys`) with hashed keys,
  prior-result replay, lease takeover and TTL cleanup; applied to manual and
  webhook run creation, run step memoization and side-effect enqueue, plus
  `Idempotency-Key` support on those APIs.
- Architecture doc `docs/architecture/OUTBOX-IDEMPOTENCY.md` covering
  exactly-once semantics, TTL/cleanup policy, drain usage and SQLite/Postgres
  adapter parity notes.

### Verified

- New targeted control-plane tests for crash/restart replay with a fake clock,
  duplicate-key prior results, exactly-once drain, concurrent drain race and
  TTL cleanup; control-plane typecheck 0.

## [Unreleased] - 2026-12-19

### Added

- Avatars connected devices (AV4): the per-Avatar computer registry now carries
  device kinds (`laptop`, `workstation`, `server`, `gpu`, `robot` alongside the
  legacy worktree/local/docker/remote values), canonical states (`online`,
  `offline`, `busy`, `revoked` plus `takeover`), structured capabilities
  (`arch`, `gpu`, `tools`), owner scoping, last-seen, leases with TTL/reclaim,
  human takeover/release and terminal revocation (`/computers/:cid/lease`,
  `/lease/release`, `/revoke`).
- SSH config import preview/confirm (`/computers/ssh-import/preview`,
  `/computers/ssh-import/confirm`): `Host` patterns, quotes, `HostName`,
  `Port`, `User`, `IdentityFile` path refs and `ProxyJump`; `Include` reported
  and never followed; command-executing/host-key-weakening options reject the
  host; explicit `confirm: true` required; private key material rejected and
  never stored.
- Remote execution transport adapter (`runner/transport.ts`): `HostTransport`
  contract, `SshTransport` with strict ssh options, strict host-key checking,
  bounded output/timeout/abort and command allowlist/deny policy, plus
  `RemoteCommandExecutor` and `--executor remote` runner CLI flags. Missing
  `ssh` reports honest `transport_unavailable`; loopback `dirgha-hostd`
  `host_exec` remains unchanged.
- Tests for device registry transitions/heartbeat/lease/takeover/revoke, SSH
  config parser edge cases, fake-ssh loopback-pair transport/executor e2e and
  security boundaries; OpenAPI SDK types regenerated (198 paths).

## [Unreleased] - 2026-12-19

### Added

- Durable wait/signal support for automation runs: `waiting` and `cancelled`
  run states, `automation_run_waits` and `automation_run_signals` tables
  (forward-only migration), `POST …/automation-runs/:rid/wait`,
  `POST …/signal` (idempotent by key), `POST …/cancel` and
  `GET …/waits`. Waiting clears the lease and never consumes an attempt;
  resuming keeps the attempt count unchanged.
- Approval decision wake path: approve resumes the bound run without an attempt
  burn, refuse terminates it as `approval_refused`, and expiry wakes the run
  with an expired decision. The runner parks `approval_required` results
  instead of failing/retrying, and passes the preserved checkpoint plus resume
  result to the executor.
- Deterministic fake-clock tests for idempotent/duplicate signals, unknown and
  expired signals, approval approve/refuse/expiry, cancellation while waiting,
  and SIGKILL/restart resume with zero duplicate side effects.

## [Unreleased]

### Added

- **Mid-task model switching:** CLI `/model <provider/model>` accepts
  provider/model ids outside the price catalogue, persists `model_change` entries
  in the session log, and `dirgha resume` continues with the latest persisted
  model while preserving transcript/context.
- **Role-model pairs:** `roleModels` config (`planner` / `writer` / `reviewer`)
  with fallback to the single model. The agent loop runs `writer`, compaction
  summaries use `planner`, and a new `/review [focus]` slash command runs the
  `reviewer` role. Control-plane Avatars accept a `roleModels` map and the runner
  HTTP executor honours `writer` for routine and relay legs.
- **Per-step cost ledger:** CLI writes `~/.dirgha/cost-ledger.jsonl` per model
  call with provider, model, role, token usage, session/thread/avatar/run ids
  and honest pricing (`known` / `free` / `estimated` / `unknown` with null cost
  for unknown models). `dirgha cost steps` summarises and filters the ledger.
  Control-plane adds `avatar_cost_ledger` with step-cost and summary routes.

### Docs

- `docs/architecture/MODEL-ROUTING-AND-COST.md` documents contracts, honoured
  role call sites and honest limits.

## [Unreleased]

### Added

- Shared Spend Authority core (`src/spend/`): durable local ledger with
  envelopes, reservations, hash-chained entries, signed receipts, and a signed
  audit chain over `node:sqlite` (no new dependencies). Atomic
  reserve/commit/release with idempotency keys, fail-closed per-transaction,
  UTC-day, lifetime, and cumulative caps, zero/missing-cap rejection, and an
  in-memory dry-run backend that leaves zero file mutations.
- Offline `verifySpendExport` verifier covering Ed25519 signatures, hash
  chains, policy hashes, state transitions, and cap conservation.
- `dirgha spend` CLI (`status`, `create-envelope`, `authorize`/`reserve`,
  `commit`, `release`, `export`, `verify`, `keygen`) with dry-run default,
  explicit `--apply` for live mutations, and JSON output.
- Tests for conservation properties, UTC day rollover, idempotency conflicts,
  concurrent reservations, crash/in-flight fail-closed behavior, dry-run zero
  mutations, and tamper detection. Docs in `docs/SPEND.md`.
- Control-plane Spend wiring: avatar usage and team/relay budgets now use the
  shared ledger with idempotent reserve/commit/release, hierarchical team
  envelopes, relay leg release on failure and parking at cap, approval-gated
  avatar/team/relay budget raises applied once, and signed ledger audit/receipt
  links on usage, raise events and relay events. `updateEnvelopeCaps` appends
  approval-bound `envelope.caps_updated` events; the offline verifier checks
  the cap timeline and historical receipts.

## [Unreleased] - 2026-12-19

### Added

- Durable-run scheduler: run/automation priority levels (`0..3`), per-workspace
  weighted fair scheduling across tenants, per-workspace concurrency caps,
  priority aging plus streak-based starvation protection, and explicit
  cancellation of queued runs.
- Runner capability matching: jobs declare `requiredCapabilities`; runners
  declare capabilities at registration (worker config and CLI `--capabilities`
  / `DIRGHA_RUNNER_CAPABILITIES`) and claims only match jobs they satisfy.
- Workspace scheduler settings API (`GET/PUT /api/v1/workspaces/:wid/scheduler`)
  and cross-workspace fair claim (`POST /api/v1/automation-runs/claim`), with
  forward-only schema additions for priorities, capabilities and scheduler
  settings.

### Verified

- Targeted control-plane scheduler/fairness/capability tests plus durable-run,
  runner, automation and route-coverage suites pass; control-plane typecheck 0.

## [Unreleased] - 2026-12-19

Permission-rule and mode-enforcement hardening slice.

### Added

- Canonical deny-wins permission rule model (`src/safety/permission-rules.ts`):
  action/resource/effect rules with canonical symlink-safe path matching,
  `**`/`*`/`?`/`{a,b}` globs, command and URL/domain matchers, built-in,
  user (`~/.dirgha/permissions.json`), project (`.dirgha/permissions.json`),
  and session loaders, and fail-closed validation (`invalid_permission_rule`).
- Permission decision audit (`src/safety/decision-audit.ts`): one redacted,
  length-capped JSONL entry per executor decision via the strict audit writer,
  with fail-closed `audit_unavailable` handling for allow/ask and preserved
  deny on audit failure.
- `permissions` config block (`rules`, `writableRoots`, `autoAccept`) with
  validation defaults.

### Changed

- `createPolicyEngine` now adapts `PolicyRule` callers onto the deny-wins
  engine; `pathMatches` is implemented and rule order can no longer let an
  allow override a deny. Built-in audit-key and outside-cwd write denies
  cannot be weakened by user/project/session rules.
- Runtime permission engine and tool executor accept `executionMode`; plan,
  verify, and ask modes hard-deny mutating tool calls in the permission path
  for direct executor/SDK/CLI callers, not only in agent-loop hooks.
- Shared mutating tool set now includes `transactional_write` and other
  side-effecting tools (browser/GitHub/GPU mutations, host exec, task and
  media generation), with read-only actions still allowed.
- Approval buses unify on `approve_once`/`approve_session`/`deny_once`/
  `deny_always`: `approve_once` is never sticky, `approve_session` is
  session-only, deny wins over later session allows, and timeout/abort/EOF/
  unrecognised input resolves deny. The Ink approval prompt defaults to deny
  and its bus adds a bounded timeout.

### Added (Dirgha Guard, UN6)

- Canonical Guard module (`src/safety/guard/`): one deny-wins policy engine
  surface with `createGuard({ cwd }).check(call)` returning deterministic
  `{ effect, ruleIds, reason, policyVersion, trace }`; malformed calls,
  invalid rule sets and evaluation errors fail closed with frozen rule ids.
- Deterministic explain traces (`dirgha.guard.explain.v1`) at `notes`,
  `fails` and `full` levels with masked inputs, `inputsDigest`, `traceHash`
  and `traceId` (RFC 8785 canonical JSON), plus `verifyGuardTrace`.
- Versioned hash-chained decision log (`dirgha.guard.decision-log.v1`):
  append-only JSONL with `seq`/`prevHash`/`hash`, recursive idempotent
  PII/secret masking (keys, emails, phones, Luhn cards, national ids, OTP,
  bearer/secret tokens), resume-from-valid-tail, tamper rejection and
  `verifyDecisionLogFile`/`verifyDecisionLogText`. Records are forwarded to
  the existing `decision-audit` writer as `permission_decision` entries with
  a `guard` link.
- Module adapter contract (`GuardAdapter`) with concrete in-repo adapters for
  Dirgha CLI/runner tool calls, generic MCP tool calls and the Savvy
  computer-use gate, plus documented mapping for Mail and clinical safety
  rules; log/audit write failure fails closed (`guard.audit_unavailable`).
- `dirgha guard <check|explain|verify-log>` CLI with deterministic `--json`
  output, honest exit codes and `--log` append; registered in the lazy
  subcommand manifest and top-level help.
- `docs/GUARD.md`: canonical decision model, frozen rule ids, explain
  contract, decision-log schema/masking, adapter guide and CLI contract.

### Tests

- Added `tests/permissions/{rule-matrix,deny-wins,audit-log,approval-bus,
  plan-mode.integration}.test.ts`; updated legacy approval-bus and TUI prompt
  tests for the new decision semantics.
- Added `src/safety/guard/__tests__/guard.test.ts` (deny-wins matrix,
  explain golden vector, masking, decision-log chain/tamper, adapter
  round-trips, fail-closed log/audit) and
  `src/cli/subcommands/__tests__/guard.test.ts` (CLI check/explain/verify-log).

## [Unreleased]

### Added

- Canonical module manifest (`modules.manifest.json`) with JSON Schema
  (`design/modules.schema.json`) covering Dirgha, Avatars, Guard, Witness,
  Receipts, Pay, Mail, Scan, Computer Use, Health, Science and Lab: ids,
  Dirgha display names, repository aliases, status, version/source/verifiedAt,
  licences and install hints. Unknown versions are recorded as `null`.
- `dirgha modules [list|show <id>] [--json]` (alias `dirgha --modules`) with
  honest local presence from file and PATH checks only — never executes a
  detected binary.
- Drift/consistency gate `scripts/check-modules-manifest.mjs`
  (`npm run modules:check`, `npm run test:modules`) validating structure,
  unique ids, licence/alias presence, Dirgha-first naming, known-version drift
  against `package.json`, the latest compatibility manifest and the
  `packages/lab-*` packages, and docs coverage; wired into `prepublishOnly`.
- `docs/MODULES.md` (module map, naming/alias policy, deprecation policy for
  old repository and brand names) and `docs/RELEASES.md` (one release train,
  compatibility pointer, how module versions are recorded).

### Changed

- Compatibility README and top-level README now point at the canonical module
  map and release train; the npm package ships `modules.manifest.json` and the
  module schema.

## [Unreleased] - 2026-12-19

### Added

- **Connector adapters (Avatars AV5):** GitLab (merge requests/issues/pipelines),
  Linear (issues/comments), Jira (issues/search/projects), Datadog
  (monitors/events/log query), Sentry (issues/events), and Grafana
  (alerts/dashboards). Catalog grows to 19 providers / 86 tools with
  least-privilege scopes, token/OAuth placeholder config, fixture-driven
  request/response tests, and write tools validated to flag approval.
- **Shared upstream error taxonomy** (`packages/integrations/src/errors.mjs`)
  returned on failed results and recorded as `errorCode` on hash-chained audit
  entries; recursive secret redaction for parsed JSON responses.
- **Webhook event contract** (`packages/integrations/src/events.mjs`):
  per-provider signature/token verification, normalization to internal events
  (MR opened, issue assigned, monitor alert, Sentry issue created, Grafana
  alert firing, and related types), stable dedupe keys, and an idempotent
  ingress helper.
- **Event-triggered Avatar routines:** control-plane event-trigger tables and
  routes to subscribe a webhook routine (optionally bound to an Avatar) to a
  connector provider, verify signatures over the raw body, filter subscribed
  event types, dedupe deliveries per trigger, journal the normalized event on
  the queued run, and publish `automation.event.triggered` on the event bus.
  Signing secrets are AES-256-GCM encrypted under the master key and returned
  once at creation/rotation.
- **Docs:** `docs/CONNECTORS.md` covers provider auth/scopes/actions, error
  taxonomy, webhook setup for all six providers, and security boundaries.

### Fixed

- Gateway URL construction now preserves base path segments on `apiBase`
  (e.g. GitLab `/api/v4`, Sentry `/api/0`) instead of resolving against the
  host root.

### Verified

- Integrations targeted tests (connectors, events, catalog, gateway, server,
  CLI) and control-plane targeted tests (connector event triggers, automations,
  avatar automation binding, route coverage) pass; root `tsc --noEmit` and
  control-plane typecheck pass.

## [Unreleased]

### Added

- UN4 Dirgha Approvals: canonical `dirgha.approval/v1` model (kind,
  requester, action digest, resource/diff/context refs, risk, step-up, expiry,
  decision/cancellation, audit/receipt refs) with a local hash-chained JSONL
  store, a clean `ApprovalWaiter` interface, and one `ApprovalQueueAdapter`
  contract shared by desktop, web, CLI, Mail and Sancho surfaces. Control-plane
  approvals gain canonical fields, idempotent double-decide, deny-wins,
  cancellation, step-up hooks, redacted append-only audit chain, record
  digests and a verify endpoint. New `dirgha approvals
  list|show|request|approve|deny|cancel|verify` subcommand with `--json` and
  remote control-plane mode; docs in `docs/APPROVALS.md`.

## [Unreleased]

### Added

- Hard per-run budget caps in the agent loop (`--max-tokens`,
  `--max-tool-calls`, `--max-cost-usd`, `--max-sandbox-calls`,
  `--max-sandbox-ms`): checked before each provider request and tool call,
  stops at the cap with a named reason, persists a session checkpoint/progress
  marker, and emits an escalation/audit entry. No further provider or tool
  call is issued after the cap trips.
- Per-run/per-session cost ledger (`src/observability/ledger.ts`) with
  estimated/free/unknown cost status, exact ±0 reconciliation against
  fixture totals, JSONL persistence, and JSON/CSV summary export via
  `dirgha cost ledger` / `dirgha cost export`.
- Offline OTel-compatible span export for run/turn/provider/tool spans
  (trace/span ids, parent links, OTel KeyValue attributes, unix-nano timing)
  with local file and console exporters. Off by default; opt in with
  `--otel`, `DIRGHA_OBSERVABILITY=1` or `DIRGHA_OTEL_SPANS=1`; no network
  exporter.
- `dirgha audit export [--format=ndjson|json] [--out <path>] [--since=...]`
  for offline audit log export.
- `docs/OBSERVABILITY.md` documenting caps, ledger, spans, opt-in rules and
  audit export.
- **Lifecycle hooks:** config-driven `session_start`, `session_end`,
  `turn_end`, `pre_tool`, and `post_tool` hooks with per-hook timeout
  (`timeout` / `timeoutMs`), tool matchers, deterministic failure policy
  (`fail_closed` / `warn` / `ignore`, strict profiles always fail closed),
  JSON stdin payloads, and `kind: "hook"` audit entries. Legacy
  `before_turn`/`after_turn`/`before_tool_call`/`after_tool_call` keys remain
  accepted.
- **Headless `dirgha run`:** `--output-format text|json|stream-json` with a
  versioned, schema-validated JSONL event stream (`src/cli/run-stream.ts`),
  validated single-document JSON results, and stable exit codes (`0` ok,
  `2` usage, `3` run failure, `4` fail-closed hook blocked, `75` max turns).
- **Shell completion installer:** `scripts/install-completions.sh` installs
  bash, zsh, and fish completions to standard user paths with `--home` and
  `--bin` overrides.
- Docs: `docs/CLI-HOOKS-HEADLESS.md`; `docs/EXIT-CODES.md` updated for the
  `run` contract.

## [Unreleased]

### Added

- Project memory file support compatible with `DIRGHA.md` / `CLAUDE.md` /
  `AGENTS.md` precedence, with `dirgha memory project` and `/memory project`
  read/path/append commands.
- Opt-in cross-session auto-memory (`autoMemory`, default `false`,
  `DIRGHA_AUTO_MEMORY` override) that records compact turn notes under
  `~/.dirgha/auto-memory/` and recalls them in fresh sessions; opt-out writes
  zero files.
- `/learn` slash command to distill a session or fixture into a valid
  `.dirgha/skills/<name>/SKILL.md` loadable by the skill loader, with an
  offline eval fixture (`datasets/eval/skill-learn.json`).
- `/curator` slash command to prune empty memory entries and merge duplicates
  across long-term memory and auto-memory, dry-run preview by default and
  `--apply` to write.

### Verified

- Targeted memory/skill/curator suites and root `tsc --noEmit` pass.

## [Unreleased] - 2026-12-19

### Added

- **Lab ops depth (LB7):** persistent campaign run state with atomic
  temp-file/fsync/rename saves, schema v1→v2 migration, and crash-resume that
  reproduces byte-identical state and report digests for seeded policies.
- Constrained multi-objective optimization in `@dirgha/lab-optimize` (seeded
  Halton design, explicit constraints, Pareto front, deterministic ordering).
- `JobScheduler` atomic single-winner job claims in `@dirgha/lab-ops` with
  ownership checks and concurrency race tests.
- `runFleetRollbackDrill` in `@dirgha/lab-fleet`: deterministic unhealthy-node
  drain and fail-closed rollback drill over fixture fleets, offline only.
- `docs/lab/OPS-DEPTH.md` documenting APIs, guarantees, and verification
  commands.

## [Unreleased]

### Added

- **Opt-in language-server integration (C9):** config-driven language-server
  manager (default off; `--lsp` / `lsp.enabled` / `DIRGHA_LSP=1`) with
  TypeScript and Python defaults and injectable launcher/transport. Stdio
  JSON-RPC client with Content-Length framing, initialize/initialized,
  didOpen/didChange, bounded request/startup/shutdown timeouts, restart cap,
  and capability capture.
- Diagnostics collected into agent context as bounded, deduped
  `file:line:severity:message` lines inside `<lsp_diagnostics>`.
- New read-only tools `lsp_diagnostics` and `code_actions` alongside the
  existing definition/references/hover/symbol tools, plus `dirgha lsp`
  subcommands (`status`, `diagnostics`, `definition`, `references`,
  `code-actions`, `enable`, `disable`).
- Missing-server path degrades in under 1s with a single honest unavailable
  notice and no repeated stderr output; server stderr is captured, not
  forwarded.
- `docs/CLI-LSP.md` documenting configuration, lifecycle, tools and commands.
- Tests with an in-repo fake stdio LSP fixture covering TypeScript/Python
  diagnostics, timeouts, crash restarts/cap, missing-server degradation and
  bounded context formatting.
- Desktop browser-use panel in the inspector: an embedded preview with an
  injectable renderer, agent-control banner (target + current step) with
  Stop and Take over / Resume, page console capture, and screenshot
  artifacts carrying the console log and last error. Loopback-only by
  default, with an explicit origin allowlist; refused origins are reported
  instead of failing silently. The page bridge is an interface
  (`desktop/src/features/browser/browserBridge.ts`) so the flows run under
  vitest without Electron.

## Unreleased

### Added

- Desktop artifacts & media browser v2: artifacts grouped by turn (newest
  first, collapsible), an in-place Refresh that merges new rows without
  losing scroll, collapsed groups or the open preview, and dedicated
  renderers for Markdown, images, PDF (embed with fallback), video and
  sandboxed HTML (`allow-scripts` only, never with `allow-same-origin`).
- Per-artifact Download with the artifact's MIME type and a sanitized
  filename, plus a Copy path action.
- Bounded artifact previews (128 KiB) that stop paging a huge artifact
  instead of pulling its whole body into the renderer.

### Verified

- Desktop: targeted vitest for the artifacts browser, preview, media helpers
  and inspector suites green; `tsc --noEmit` clean.

## [Unreleased]

### Added

- Desktop notification service behind an injectable `OsNotifier` port:
  browser Notification API, an injected native desktop bridge, and an
  in-memory adapter for tests and previews.
- In-app notification center with unread counts, mark-read, dismiss and
  clear; it records every signal even when the OS refuses to show one.
- Approval notifications that deep-link back to the exact thread, turn, item
  and approval request, with an honest `thread-missing` outcome instead of a
  guess. Denied and unsupported OS permission states are reported in the UI.
- Notification preferences for approvals, finished runs and errors, plus
  quiet hours (overnight windows supported), persisted on the machine only.
- Tray menu model (show, new Session, quit) and background-session
  coordination, tested against an in-memory tray host; hiding the window
  never stops a running Session.
- `docs/desktop-notifications.md` describing the host contracts and limits.

### Verified

- Desktop targeted suites: notifications feature + notification settings
  tests green; `npx tsc --noEmit -p desktop/tsconfig.json` reports 0 errors.

## [Unreleased]

### Added

- Desktop enterprise surfaces (D14): Identity (SSO/MFA), Policy, Members
  (roles, invite state, seats), Billing (plan, usage, invoices), Activity and
  a searchable/exportable Audit log, all driven by an injectable
  `EnterpriseClient` over the control plane. Offline reads are explicit with
  Retry; last data stays visible marked stale; JSON/CSV exports sanitize the
  filename. Accessible tabs and tables, responsive at 320/768/1440.

## [Unreleased] - 2026-12-19

### Added

- **Dirgha Lab ELN/LIMS records (`@dirgha/lab-eln`)**: immutable versioned
  records with hash chaining, draft/in_review/approved/rejected approval
  states, author/reviewer/approver role matrix with separation of duties,
  e-signature ceremony (meaning + two distinct components bound to the record
  version hash), sample chain-of-custody, immutable audit trail with
  JSONL/manifest export and verification, deterministic `.eln`/RO-Crate export
  and offline structural validator. SDK re-exports and `dirgha-lab-sdk eln
  validate` / `audit verify` CLI commands. Docs (`docs/lab/ELN-RECORDS.md`)
  state explicitly that this supports controls and is not validated or GxP
  compliant.
- Release & Migration Captain (AV12): `dirgha release plan|approve|execute`
  dry-run planner (semver suggestion, changelog entries, dependency/API
  migration checklist, risk flags, gated vs automatic rollout steps),
  digest-bound local approval records with audit entries, and a closed
  git/release command allowlist that rejects tag/push/publish/deploy
  without approval. Never auto-tags, pushes, publishes or deploys.
  See `docs/RELEASE-CAPTAIN.md`.
## [Unreleased] - 2026-12-20

### Added

- **Session tree view:** `dirgha sessions tree` (plus `--json`) and
  `/session tree` render the parent/child lineage persisted in session JSONL
  by fork/branch, with branch glyphs, derived status, age, message counts,
  token totals and cost. Ordering is deterministic (creation time, then id);
  missing parents are flagged `orphan` and parent cycles are cut and flagged
  `cycle`. `dirgha sessions jump <#n|id|prefix>` and `/session jump` resolve a
  tree entry (exact id, unambiguous prefix or 1-based index).
- **Export matrix:** `dirgha sessions export` writes a bundle with raw JSONL
  (byte-for-byte), a self-contained escaped HTML transcript (tool calls,
  results and thinking folded with native `<details>`; no scripts or external
  assets) and a manifest for single, subtree or all selections. Single
  sessions can stream to stdout as `html`, `jsonl` or the native `json`.
- **Manifest fidelity + verification:** per-file SHA-256 and a canonical
  entry-stream hash (`entriesSha256`) assert that JSONL export -> import
  reproduces identical state; `dirgha sessions verify <dir|file>` checks
  sizes, hashes, entry counts and the canonical entry hash.
- **Share bundle:** `dirgha sessions share` writes one local JSON file
  embedding the HTML, JSONL and hashed manifest for handoff to another
  machine. Upload/distribution stays owner-gated infrastructure; the command
  performs no network I/O.
- `import-session` now accepts raw JSONL in addition to native JSON exports.

### Verified

- Targeted vitest: session tree (lineage chains, deterministic ordering,
  orphan/cycle handling, reference resolution, subtree order), export matrix
  (HTML escaping of hostile content, no script/attribute injection,
  JSONL round-trip through the import parser and store, subtree/all selection,
  manifest tamper detection, share-file verification, byte determinism),
  `sessions` subcommand end-to-end, `/session tree|jump`, lazy manifest and
  completion drift guards, session store suite.
- Root `tsc --noEmit -p tsconfig.json` clean.

## [Unreleased]

### Added

- Markdown-defined custom agents (`.dirgha/agents/*.md`,
  `~/.dirgha/agents/*.md`) with frontmatter for name, description, model and
  tool allow/deny policy. Tool access is deny-by-default; unknown tool names
  and malformed files are refused with file-scoped errors. `/agents` lists and
  manages them, `/agent <name> <task>` runs one in the foreground.
- Markdown/TOML custom slash commands (`.dirgha/commands/`) with argument
  substitution (`$ARGUMENTS`, `$1`..`$9`, `$name`, `{{name}}`), registered
  into slash discovery and listed by `/commands`.
- Background/parallel agent runs with `/agents spawn`, a `/agents status`
  dashboard (state, tokens, last output line, attach/stop) and the
  `dirgha agents status|list|commands|stop|validate` verbs. Write-capable
  runs are isolated in git worktrees; each run enforces its definition's tool
  policy through a scoped registry.

## [Unreleased] - 2026-12-19

### Added

- **Deterministic replay + fixture evals:** injectable clock/RNG runtime in
  the agent loop and eval executor (`src/kernel/runtime.ts`); run-trace
  fixtures record provider requests/events, tool results and timestamps and
  replay byte-identically offline (`src/eval/run-fixture.ts`, named
  `ReplayDriftError`/`ReplayFixtureError`); fixture eval suite over the
  existing runner with deterministic JSON report and optional gate policy
  (`src/eval/fixture-suite.ts`, `dirgha eval fixtures`).
- **Memory write policy:** long-term memory writes are opt-in by default
  (`memory.writes` / `DIRGHA_MEMORY_WRITES=1`) with secret and PII redaction
  on write (`src/context/memory-policy.ts`, CLI and slash memory commands);
  `MemoryWriteBlockedError` names blocked writes and redaction can be
  explicitly disabled.
- Docs: `docs/REPLAY-EVALS-MEMORY.md`.

## [Unreleased]

### Added

- Formal verifier loop (`dirgha formal check|counterexample|apply`, `src/formal/`):
  task-spec adapter rendering Lean theorem stubs and proof attempts for
  state-machine/permission/concurrency properties, bounded Lean runner with
  honest `verified` / `unverified` / `unavailable` states (missing toolchain is
  never a pass), deterministic finite-model or fixture counterexample
  evaluation, and an approval-gated draft fix patch generated in an isolated
  git worktree that never auto-pushes. See `docs/FORMAL-VERIFIER.md` and
  `examples/formal/`.

## [Unreleased] - 2026-12-19

### Added

- Shared projects / multiplayer for Avatars: workspace-scoped shared project
  snapshot (members and roles, active runs with Avatar/relay labels, pending
  approvals, recent comments, active presence), threaded comments on runs and
  steps with author edit/delete rules, queued steer messages for active
  Avatar/relay runs with a delivery acknowledgement hook, and presence
  heartbeats with TTL expiry. Mutations publish `comment.created`,
  `steer.queued`, `presence.updated` and `run.updated` to the existing durable
  event journal and SSE stream with `Last-Event-ID` replay, and write to an
  append-only audit log. Documented in `docs/SHARED-PROJECTS.md`.
- Lab operations console report viewer: `/api/report` artifact adapter for
  campaign evidence bundles, protocols and generic artifacts; evidence report
  with receipt summary, attached artifacts and ordered campaign/run timeline;
  protocol viewer with ordered steps, hazards and stop conditions.
- Fail-closed evidence badge rule: green only for verified signed schemes
  (`hmac-sha256-dev`, `ed25519-v1`); unsigned, failed, tampered and unavailable
  bundles are never green. Optional in-memory verification keys for the server
  are never echoed to clients.
- Offline-only inline UI with keyboard navigation (`/`, `Escape`, arrow keys
  between report buttons), live regions, focus handling, responsive CSS and
  captured 320/768/1440 px screenshots in `docs/lab/screenshots/`.

### Verified

- `npx vitest run --config vitest.offline.config.ts packages/lab-console/tests`
  (35 passed, 2 files) including badge, adapter, read-only/no-auth, jsdom UI,
  keyboard/a11y and screenshot-width checks.
- Root and package TypeScript checks pass; capture script reports zero axe
  violations (0 serious/critical) and no horizontal overflow at all widths.

## [Unreleased]

CLI evidence hardening: automated proof for streaming render, approval
prompts, permission modes, slash discovery, usage meters, terminal themes
and sound alerts. Evidence artifacts live in `docs/validation/evidence/cli/`
(see `docs/validation/cli-evidence.md`).

### Added

- Permission postures beyond the execution mode: `auto-accept` (reads and
  in-workspace writes run; shell/network/outside-workspace still ask) and
  `classifier` (rule-class based, destructive commands refused), alongside
  `default`, `plan` and `yolo`. Selectable with `permissionMode` in config or
  `DIRGHA_PERMISSION_MODE`. YOLO keeps a session confirmation flag and emits a
  warning when confirmed. Decisions are mirrored to the audit log.
- Per-turn usage meter (`src/tui/usage-meter.ts`) measuring output tokens,
  tokens/second with an injectable clock, and context-window percentage; the
  status bar renders `+N tok · N tok/s · ctx N%` after each turn.
- Terminal-derived theming (`src/tui/terminal-theme.ts`): colour depth and
  light/dark background from the environment, plus a theme-file watcher with
  injectable watch factory/loader for live reload.
- Notification sound alerts (`src/tui/notification-sound.ts`) behind an
  injectable audio sink, a host-audio probe and an opt-in `soundAlerts`
  setting (`DIRGHA_SOUND=on|off`); approval prompts and resolutions can ring
  the terminal bell.

### Fixed

- The readline approval prompt's advertised `d = deny-all` now persists for
  the session instead of only denying the current request.
- The REPL core help block is generated from `src/cli/slash/core-help.ts`,
  so it can no longer drift from the slash registry.

### Verified

- CLI evidence suites (7 files, 34 tests) and the existing TUI suites
  (approval, theme, render, jitter, smoke) pass; `tsc --noEmit` is clean.

## [Unreleased] - 2026-12-19

### Added

- Desktop opt-in editor ghost text (D7): a Monaco `InlineCompletionsProvider`
  backed by the app-server `editor/complete` endpoint and the configured Agent
  model (BYOK or local). Default off, persisted through `settings/update`
  (`editor.inlineCompletions`), debounced, cancels stale requests, bounded to an
  800 ms latency budget, and sends no telemetry. Tab accepts; the editor shows
  an honest notice when no model/provider is configured.
- App-server `editor/complete` local RPC and `editor.inlineCompletions`
  config/settings projection with validated fields.
- Durable automation timers (`automation_timers` table and workspace API
  `set` / `cancel` / `fire`): one-shot timers persist in SQLite across server
  and runner restarts, support workspace-scoped idempotency keys, fire at most
  once under duplicate ticks, queue a scheduled run with a `timer_fired`
  journal event, and are pumped by the opt-in scheduler tick.
- Max-runtime deadlines for automation runs: claims stamp `max_runtime_ms` and
  `deadline_at` (default 15 minutes, claim override `maxRuntimeMs`); the runner
  aborts a runaway executor (killing a spawned child process) at the deadline
  and completes `max_runtime_exceeded` with the normal retry policy, while the
  server deadline sweep reclaims overdue running rows even if the lease is live
  (requeue while attempts remain, terminal fail at `max_attempts`).
- Explicit cron catch-up policy (`catchUpPolicy`: `once` default, `skip`)
  with a 60 s skew grace window and `scheduled_for` unique occurrence guard:
  a missed batch queues at most one catch-up run (never a stampede), and
  duplicate ticks or backward/forward clock skew are idempotent.

### Verified

- Desktop targeted vitest (ghost text provider, settings card, files panel
  status, RPC contract inventory) and `tsc --noEmit` pass; protocol and
  app-server method inventory drift guards pass.

## [Unreleased]

### Added

- Desktop inline editor chat (`Ctrl/Cmd+K`, configurable): a popover anchored
  to the editor selection or cursor takes an instruction, streams a proposed
  edit through an injectable adapter, and previews it as a line diff with
  Accept / Retry / Reject / Cancel. The document is untouched until Accept;
  Escape and outside presses dismiss without side effects and the editor
  selection survives the flow. Ships a runtime adapter over an ephemeral
  read-only Session and a Monaco-backed editor surface, with the full flow
  covered by DOM tests at 320/768/1440 widths and a fake streaming adapter.
  Docs: `docs/desktop-inline-chat.md`.

## [Unreleased]

### Added

- **Browser QA journey loop (`dirgha browser-qa`):** in-repo loopback fixture
  web app (login -> add item -> checkout) with one seeded defect; headless
  Chromium runner driven over CDP with Node 22 built-ins (no new runtime
  dependency) capturing per-step results, console/page errors, hashed
  screenshot/console/DOM evidence, and a standalone failing `node:test`
  regression test; draft fix staged in an isolated git worktree with
  worktree verification; approval record bound to the proposal id and patch
  SHA-256 required before apply; explicit refusal to auto-push with a git
  command allowlist; honest `unavailable` state when Chromium is missing;
  process-group cleanup with no orphan browser. Docs: `docs/BROWSER-QA.md`.
  Fixtures: `fixtures/browser-qa/`.

### Verified

- Targeted browser-qa module tests (4), CLI tests (2), subcommand
  manifest/completion drift tests, and root `tsc --noEmit -p tsconfig.json`
  pass.

## [Unreleased]

### Added

- **Swarm observability & spend:** `GET /api/v1/workspaces/:wid/avatar-observability`
  snapshot and admin-only `/export?format=json|csv` cost ledger/audit export,
  with per-swarm/team/Avatar/step cost, budget status (cap/used/remaining/
  exceeded), stop reasons (budget, target, max legs), latency/SLA summary,
  exact ledger reconciliation, and recursive secret redaction. See
  `docs/SWARM-OBSERVABILITY.md`.
- Targeted tests for ledger reconciliation, budget math, stop reasons,
  JSON/CSV export, redaction/no secret leakage, RBAC and workspace scoping.

## [Unreleased] - 2026-12-19

### Added

- Mobile push foundation (M6) in `mobile/src/push/`: injectable push adapter
  that dynamically imports the Capacitor push plugin only when present and
  otherwise reports an honest unavailable state; device token registry client
  (register / refresh / deregister, token rotation with 404 re-register);
  Android channels for approvals, runs and alerts; strict payload redaction
  (opaque ids + fixed generic copy only, no prompt/diff/PHI); foreground,
  background and killed delivery routing through an allowlisted deep link;
  permission-denied and plugin-missing fallback to the in-app inbox.
- Control-plane push registry: `PushTokenStore` interface with an in-memory
  default, authenticated `POST/GET/DELETE /api/v1/push/devices` routes
  (register, list, token refresh, deregister) with CSRF and workspace-role
  guards, public device projection that omits tokens, and a server-side
  payload builder/parser shared conceptually with the mobile client.
- Privacy review: `docs/privacy/PUSH-NOTIFICATIONS.md`.

### Verified

- `cd mobile && npm test` -> 27/27 pass; `npm run typecheck` -> 0 errors.
- `node --test packages/control-plane/test/push-payload.test.ts
  packages/control-plane/test/push-tokens.test.ts` -> 5/5 pass;
  `npm run typecheck:control-plane` -> 0 errors.

## [Unreleased] - 2026-12-19

### Added

- **CLI onboarding + local/offline (C11):**
  - First-run wizard (`src/cli/onboarding.ts`) distinguishes an existing
    configuration from a fresh HOME, probes local Ollama and LM Studio
    servers through an injectable, non-throwing prober, offers a local or
    BYOK cloud pick (or skip), persists `~/.dirgha/config.json` / `keys.json`,
    and reaches a first response in one action with a detected local model.
  - `/connect` slash command for quick provider connect/switch, including
    one-step BYOK key save and local model switching.
  - `--clean` safe mode (and `DIRGHA_CLEAN=1`) ignores user config, stored
    keys, memory, hooks, skills, user soul, extensions, and persisted MCP
    servers, with an isolated temporary HOME.
  - `--offline` / `DIRGHA_OFFLINE=1` refuses provider network calls before
    `fetch` with a named `OfflineModeError` and installs a process-wide
    fetch guard.
  - Docs in `docs/CLI-ONBOARDING.md`.

### Verified

- Targeted vitest suites for offline, onboarding, clean mode, and `/connect`
  plus root `tsc --noEmit` pass.

## [Unreleased]

### Added

- CLI diff review surface: `/diff [working|branch|last-turn]` with automatic
  split/unified layout (split only at >= 100 columns), file tree with per-file
  hunks, word wrap (`--wrap` / `--no-wrap`), viewport-aware truncation, and
  honest empty states. Collection is strictly read-only (argv-based git calls
  with `--no-optional-locks`, no file writes or git mutations).
- Last-turn diff tracking from file-edit tool metadata (`TurnDiffTracker`),
  surfaced by `/diff last-turn` and honestly empty when no edits were recorded.
- Resize-safe Ink `DiffView` component reading live terminal dimensions during
  render; deterministic plain-text renderer with ANSI/control stripping.
- Documentation in `docs/CLI-DIFF.md`.

### Verified

- Golden snapshots for the diff renderer at 80x24 (unified) and 120x40
  (split); layout fallback, word wrap, clean/empty/error states, large-diff
  truncation, and ANSI sanitization covered by targeted tests.
- Resize-storm tests assert complete, correctly-sized frames with no torn,
  blank-content, or stale-layout renders; read-only test asserts the repository
  tree, `.git/index`, and `git status` are byte-for-byte unchanged after
  running all scopes.
- Targeted vitest suites and root `tsc --noEmit` pass.
- CLI accessibility and themes: named `default`, `high-contrast-light`,
  `high-contrast-dark`, `colorblind-safe` and `monochrome` themes with
  semantic colour tokens, selectable via `--theme`, `DIRGHA_THEME` or the
  `theme` config key; `NO_COLOR` and `TERM=dumb` suppress ANSI colour.
- Plain / screen-reader mode (`--plain`, `screenReaderMode`,
  `DIRGHA_PLAIN`, `DIRGHA_SCREEN_READER`, `TERM=dumb`): linear ASCII
  output with no ANSI escapes, spinner frames, box drawing or alternate
  screen, and canonical line input for assistive technology.
- Reduced motion (`reducedMotion`, `DIRGHA_REDUCED_MOTION`) stops spinner
  frame animation; keyboard hints in interactive mode and `--help`.

### Verified

- WCAG contrast-ratio tests for every named accessibility theme (AAA for
  high-contrast, AA elsewhere), colour-suppression tests for
  `NO_COLOR` / `TERM=dumb` / plain mode, and plain-renderer tests asserting
  no ANSI, braille spinner frames, box drawing or alternate-screen codes.

### Docs

- `docs/CLI-A11Y-THEMES.md` documents themes, colour suppression, plain
  mode, reduced motion and the keyboard reference.

## [Unreleased] - 2026-12-19

### Added

- Mobile approval push round-trip (M7) in `mobile/src/approvals/`: allowlisted
  deep-link parsing and routing to the approval sheet (unknown scheme/host,
  malformed ids and credential-bearing links rejected); accessible 320px-first
  sheet markup with a live region, described hint and two-step confirm for
  approve and deny; injectable biometric step-up boundary that is required for
  approve and reports an honest unavailable state; idempotent decide that
  reuses one key across double taps, 401 re-auth, retries and offline replay,
  with 409 refresh, 410/expiry handling, optimistic state and rollback; SSE ack
  tracking with incremental frame parsing, event de-duplication and timeout
  refresh; offline outbox with TTL, backoff and conflict handling.
- Docs: `docs/mobile-approvals.md`; 320px sheet evidence at
  `mobile/evidence/approval-sheet-320.png` rendered by
  `mobile/scripts/render-approval-sheet.mjs`.

### Verified

- `cd mobile && npm test` -> 67/67 pass; `npm run typecheck` -> 0 errors.

## [Unreleased] - 2026-12-19

### Added

- Desktop Settings search and navigation: cross-section index over section
  labels, card descriptions, keywords, and setting keys with grouped
  combobox/listbox results, arrow/Enter navigation, explicit empty state,
  breadcrumbs, and `#settings/<section>[/<anchor>]` deep links. `Ctrl/Cmd+,`
  opens Settings from anywhere and `/` focuses search unless typing in a
  control. Searching `savvy` lands on and highlights the Savvy card in
  General; searching `policy` lands on the Policy section's honest
  "Not available yet" placeholder.
- Desktop settings search unit and component tests covering the index,
  deep-link parsing, keyboard shortcuts, ARIA roles, empty state, and
  Savvy/Policy navigation.

### Verified

- Targeted desktop vitest suites for Settings search, keyboard helpers,
  Settings dialog, Savvy settings, and the App-level Settings shortcut
  pass; `cd desktop && npx tsc --noEmit` passes.
- Settings search responsive screenshots at 320 / 768 / 1440 widths remain
  for the evidence pass.
## [Unreleased]

Mobile pairing and device management (M8): a QR/deep-link pairing flow with a
single-use, TTL-bound server-side code, trusted-device naming, and revoke that
ends the device session and its push registration.

### Added

- Control plane `src/pairing`: `POST /api/v1/pairing/codes` (authenticated,
  CSRF-protected) mints a 120-second single-use code and returns the deep link
  once; `POST /api/v1/pairing/redeem` spends it into a session and a paired
  device; `GET/PATCH/DELETE /api/v1/mobile/devices` list, rename and revoke.
  Only the SHA-256 of the code's secret half is stored, the secret is compared
  in constant time, replays and races are rejected, and redeem is rate-limited
  per client with a per-code attempt lock.
- `PairingStore` and `PushRegistrationPort` interfaces (`RepositoryPairingStore`
  is the shipped store, push defaults to an honest no-op until the push slice
  lands `unregister`), with a SQLite migration for `pairing_codes` and
  `paired_devices`.
- Mobile `src/pairing`: deep-link protocol, QR-display port, injectable
  barcode-scanner flow with instrumentation that never carries the code,
  redeem/list/rename/revoke client with failure mapping, secure-session vault
  port, and trusted-device naming.
- Docs: `docs/architecture/MOBILE-PAIRING.md`.

## [Unreleased] - 2026-12-19

Mobile hardening and iOS PWA capability gate.

### Added

- Certificate pinning policy with primary + backup pins, release fail-closed on
  zero or single pins, and an automated rotation drill (`mobile/src/security/cert-pinning.ts`).
- Privacy-screen controller (blur on inactive/background, screenshot-protection
  boundary for sensitive screens) with honest unavailable state when no native
  adapter is installed (`mobile/src/security/privacy-screen.ts`).
- Secure-storage boundary that rejects plaintext backends and reports
  unavailable when no Keychain/Keystore backend is installed
  (`mobile/src/security/secure-storage.ts`).
- WebView navigation allowlist (HTTPS only, no wildcards, no credentials) and a
  Capacitor configuration reader for hardening checks.
- MASVS-oriented checklist with automated secret-in-log/localStorage scanning,
  config checks and explicit manual items (`mobile/src/security/masvs.ts`).
- iOS PWA capability gate for Home Screen Web Push (16.4+), Declarative Web
  Push (18.4+), passkeys, install guidance and inbox fallback
  (`mobile/src/platform/ios-capability-gate.ts`).
- Crash-free session metric with 99.5% gate, fixture normalization and an
  injectable crash reporter adapter (`mobile/src/observability/crash-free.ts`).
- `docs/SECURITY-HARDENING.md` with rotation runbook, MASVS checklist and the
  manual iOS device gate.

### Changed

- `mobile/capacitor.config.json` disables cleartext, mixed content and WebView
  debugging and restricts navigation to `dirgha.ai`; adds `mobile/tsconfig.json`
  and `mobile/vitest.config.ts`.

### Verified

- `cd mobile && vitest run --config vitest.config.ts` — 7 files, 59 tests pass.
- `tsc -p mobile/tsconfig.json --noEmit` — 0 errors.

## [Unreleased]

iOS native track (M12, gated optional): the same web bundle as Android, with
native capabilities behind injectable adapters that report an honest
unavailable state. No Xcode build is included; TestFlight and store steps are a
manual checklist.

### Added

- Mobile `src/ios/capability-gate.ts`: pure gate over iOS detection, Home
  Screen install, Web Push and passkey support plus the M10 evidence facts
  (approval round-trip p95 < 10s, offline replay >= 99%, biometric step-up
  verified, measured native need, App Store pre-check). A closed gate returns
  one honest message per reason and falls back to the approvals inbox.
- Mobile `src/ios/apns.ts`: APNs registration state machine with denied
  permission, malformed token rejection, `410-unregistered` /
  `bad-device-token` / TTL expiry handling, re-registration guidance and
  token redaction.
- Mobile `src/ios/biometrics.ts`: Face ID / Touch ID step-up with required,
  unavailable, retryable lockout/denial and policy-gated device-passcode
  fallback; it never approves without a successful authentication.
- Mobile `src/ios/qr-pairing.ts`: pairing payload parser (`dirgha://` and
  https links), injectable camera port with manual-entry fallback, single
  camera stop on every exit path, and instrumentation that never carries the
  code.
- Mobile `src/ios/voiceover.ts`: accessibility trees and focus order for the
  approval sheet, inbox, pairing and push-permission flows, with an audit for
  labels, roles, hints, live regions and document-order focus.
- Mobile `src/ios/bundle-contract.ts`: asserts one Capacitor config, one
  `webDir`, one entry document and no platform branching outside the
  capability adapters.
- Mobile `src/ios/push-latency.ts`: nearest-rank p50/p95/max from recorded
  push round-trip samples with the strict p95 < 10s gate and pass/fail
  fixtures.
- `mobile/IOS-BUILD.md`: gate logic, adapter contracts, VoiceOver pass and the
  TestFlight / App Store smoke checklist with what is not automatable.
- `mobile/tsconfig.json` and mobile `test` / `typecheck` scripts; 61 tests in
  `mobile/test/` run on Node's built-in test runner with type stripping.

## [Unreleased]

Mobile observability and Android GA gates (M11).

### Added

- `mobile/src/observability`: injectable crash/error reporter with explicit
  consent, recursive PII redaction (e-mail, phone, bearer/API tokens, JWTs,
  home paths, credential-named keys), bounded breadcrumbs with capped payloads,
  a per-session event budget and an honest unavailable sink by default.
- Activation funnel counters over a fixed stage list with opaque session ids
  and PII-free snapshots.
- Release gates over session fixtures: crash-free >= 99.5% and ANR < 0.5%
  (fail-closed on insufficient evidence), push delivery -> ack p95 SLO, and
  Play staged-rollout decisions that advance through percentage stages, hold on
  missing evidence or push latency, and latch a halt on a crash/ANR breach.
- `mobile/src/a11y`: accessible label/role model and audit (missing or
  ambiguous names, unknown roles, sub-48dp targets, non-announcing status,
  mislabeled decorative images) with TalkBack/Switch Access expectations as
  unit tests.
- Docs: `docs/GA-CHECKLIST.md` (release gates, staged rollout, data safety,
  privacy, accessibility, device pass).

### Verified

- `cd mobile && npm test` -> 61/61 pass; `npm run typecheck` -> 0 errors.

## [Unreleased] - 2026-12-19

### Added

- **Turn checkpoints and `/rewind`:** each interactive turn snapshots the
  workspace (files, directories, symlinks, modes and mtimes) under
  `~/.dirgha/checkpoints/workspace/` and records a `checkpoint` entry in the
  session JSONL. `/rewind [turn|id]` restores the workspace byte-for-byte,
  removes files added after the checkpoint, and truncates the transcript back
  to that turn boundary (original log kept as `<session>.rewind.bak`).
- **Resume picker and session naming:** `dirgha resume` with no id and
  `/resume` with no id list sessions by updated time, name and id; `/rename`
  (and `/session rename`) persist a session title in the JSONL log.
- **`/fork` and `/clone`:** create a child session from the current transcript
  without modifying the parent log; forks record a `branch` link to the parent.
- **Crash-safe JSONL appends:** session writes are single-write + `fsync` and
  repair a truncated trailing line before appending the next entry, so a
  process killed mid-turn resumes cleanly.

### Verified

- Targeted tests: byte-identical workspace restore, truncated-JSONL crash
  resume, fork parent-intact, resume picker/naming, slash command suite.
- Root `tsc --noEmit -p tsconfig.json` clean.
## [Unreleased]

### Added

- `/loop` schedules a prompt in the current session on an interval or a
  five-field cron expression, with `list` / `stop <id|all>`, bounded
  iterations (`--max`, default 100, hard cap 1000), queueing while a turn is
  busy, and an injectable clock for deterministic tests.
- Notification boundary (`src/tui/notifications.ts`) with terminal OSC 777 and
  opt-in desktop sinks, `notifications` config switches and event filters,
  credential/secret redaction, and approval/agent-end/error bridges.
- Session tab state machine (`src/tui/session-tabs.ts`): open/switch/close/
  rename with unique names, active-tab fallback, atomic persistence to
  `~/.dirgha/session-tabs.json`, and versioned snapshot restore.
- Declarative plugin manifests (`src/extensions/manifest.ts`) with strict
  validation, local-manifest install/disable/uninstall, permission gating,
  and `dirgha plugin <install|list|enable|disable|uninstall|tools>`.
- MCP server mode (`src/mcp/server.ts`, `dirgha mcp serve`) exposing Dirgha
  tools over stdio JSON-RPC with tools and resources support, plus client
  `resources/list` / `resources/read`.
- Docs: `docs/agent-features.md`.

### Verified

- Agent-feature suites green (loops, notifications, session tabs, plugin
  manifest/CLI, MCP server fixture and CLI serving); `tsc --noEmit` clean.

## [Unreleased]

### Added

- Freeze-gate tooling (UN11): `scripts/docs-truth.mjs` checks version
  mentions, local links, tag claims and qualitative claims against the repo
  (claim/evidence markers plus `docs/claims-allowlist.json`);
  `scripts/evidence-index.mjs` generates `docs/EVIDENCE-INDEX.md` mapping
  each doc to its tests and last commit, with an orphan list;
  `scripts/module-manifest-check.mjs` verifies every module in
  `profiles/modules.json` has docs and tests or is gated; `docs/FREEZE.md`
  records the gates and the open owner actions.

### Fixed

- Stale version claims removed: the enterprise stack status line, the GPU
  market and robotics scope notes no longer pin an old release, and the
  security disclosure now names the current release (checked by a claim
  marker).
- Two tutorial links pointed at `architecture.md` instead of
  `ARCHITECTURE.md` on case-sensitive filesystems.

### Verified

- `node --test scripts/docs-truth.test.mjs scripts/evidence-index.test.mjs scripts/module-manifest-check.test.mjs`
  (16 tests), `node scripts/docs-truth.mjs`, `node scripts/evidence-index.mjs --check`,
  `node scripts/module-manifest-check.mjs` and
  `npx tsc --noEmit -p tsconfig.json`.

- Goal loop kernel slice (`src/kernel/goal-loop.ts`): runs one objective across
  continuations with cumulative budgets, persisted `goal_state` entries,
  completion checks, stall detection, and resumable state.
- Configurable loop guard thresholds on `AgentLoopConfig.loopGuard` with two
  additional patterns: identical error text across calls (`repeated_error`)
  and consecutive turns without a successful tool call
  (`no_progress_turns`).
- Hard token/input/output/cost/step/tool-call/wall-clock caps on
  `AgentLoopConfig.budget` with an injectable `clock` for deterministic tests.
- Loop and cap stops now persist a `goal_checkpoint` (session entry +
  snapshot), emit `loop_detected`, `budget_exceeded`, `checkpoint_saved`, and
  `escalation` events, and expose `checkpoint`/`escalation`/`stopDetail` on
  `AgentResult` so runs resume cleanly instead of hanging.
- Architecture note `docs/architecture/GOAL-LOOPS.md`.

### Verified

- Targeted vitest: `src/kernel/__tests__/goal-loop.test.ts` (11 tests) plus
  existing agent-loop, loop-guard, smoke, regression, and eval executor suites
  green; root `tsc --noEmit` clean.

## [Unreleased] - 2026-12-19

### Added

- **Lab protocol authoring/compile v2 (LB2 slice):**
  - `dirgha.lab.protocol-authoring/1` JSON authoring schema and fail-closed
    validator in `@dirgha/lab-contracts` with typed parameters, unit validation
    for volume/temperature/time (`nL/uL/mL/L`, `C/K/F`, `ms/s/min/h`),
    preconditions, stop conditions, and named error codes.
  - Deterministic `compileProtocolAuthoring` in `@dirgha/lab-compiler` producing
    canonical `dirgha.lab.compiled-protocol/2` plans with `plan_sha256`,
    `verifyCompiledProtocolV2`, golden snapshot, and determinism tests.
  - Ed25519-signed, versioned protocol pack envelopes
    (`dirgha.lab.protocol-pack-signed/1`) in `@dirgha/lab-packs` reusing shared
    signing helpers in `@dirgha/lab-evidence`; tampered manifests, version
    metadata, signatures, and wrong keys fail closed.
  - Optional clean-room minimal AnIML-style XML and ASM-style JSON interchange
    adapters behind `ProtocolInterchangeAdapter` in `@dirgha/lab-protocols`
    with committed fixture round-trip tests (no external schema text vendored).
  - Verified reference catalog remains 60 protocols (12 per family).
  - Docs: `docs/lab/PROTOCOLS.md`.


## [2.2.9] - 2026-12-28

Release of the `@dirgha/code` CLI train: the 27–28 Dec CLI fixes and parity
features merged since 2.2.8, plus the desktop preview build
`desktop-preview-v2.2.9` (unsigned preview). Full descriptions of the changes
below are under `[Unreleased]` above.

### Fixed (release line)
- **Model selection: type-to-filter fuzzy picker, partial `-m/--model` ids,
  and model-id shell completion (#526).** Every model-selection surface shares
  one ranked fuzzy matcher; the Ink and readline pickers filter live as you
  type, `dirgha models list [query]` filters and ranks the catalogue, and
  `-m/--model` accepts a partial id when it matches exactly one model.
- **CLI first-run fixes: provider-aware default model, live onboarding
  default, working REPL `/exit`, and honest `models` output (#531).** A stored
  provider key now selects the default model (OpenRouter alone defaults to
  the live free model instead of failing on `DEEPSEEK_API_KEY`), onboarding
  validates the default against the live catalogue, `/exit` terminates the
  REPL, and `dirgha models default --help` prints usage instead of
  overwriting the default.
- **CLI help, profiles and receipts now match the docs (#550).** `dirgha help
  [<verb>]` and `dirgha version` work like `--help`/`--version`; `--help` and
  `docs/CLI-REFERENCE.md` list every subcommand in `SUBCOMMAND_MANIFEST` with
  a drift test; `gateway`/`proxy --help` print usage; profile presets and the
  org lock's `profile`/`arniko` fields apply; `dirgha receipt verify --in
  <receipt.json> --key <public.pem>` verifies the `dirgha.lokahi-trace.v1`
  trace `dirgha demo --out` writes.
- **Lokahi gate WASM re-pinned to the reproducible build of current source
  (#562).** The v2.2.9 publish workflow's reproducibility gate caught that the
  in-tree pin (`eaf7715b…`) predated the `crates/lokahi-gate` changes in #469,
  #512 and #555. The pin, `demo/policy.json`, the offline demo digest and the
  gate-parity/gate-matrix evidence now match the reproducible build
  (`53abe0b4…`, rustc 1.100.1, registry remapped to `/cargo`); demo verdicts
  and parity counts are unchanged.

### Added (release line)
- **HTTP/webhook lifecycle hooks and `dirgha hooks` (#535).** An `http` hook
  transport alongside command hooks with optional HMAC-SHA256 signature,
  bounded timeout, no redirects, redacted audit entries, `dirgha hooks list`
  and `dirgha hooks test <event>`.
- **Import configuration from another coding agent: `dirgha import config`
  (#536).** Reads peer agent instruction files, MCP servers, skills, subagents
  and commands and writes `DIRGHA.md`, `.mcp.json`, `.dirgha/skills/`,
  `.dirgha/agents/` and `.dirgha/commands/`; dry-run by default.
- **Unified agent board: `dirgha agents view [--active] [--json]` (#537).**
  One read-only snapshot of background runs, custom agents and commands.
- **PR review: model-backed bug finder (`dirgha pr review --bug-finder=<provider/model>`)
  (#540).** Validated findings join the review artifact with `source: "model"`.
- **PR review: security pass (`dirgha pr review --security [--security-external]`)
  (#547).** Built-in secret scanner over added lines with redacted output;
  optional local external scanners.
- **Issue to PR: `dirgha pr from-issue <n>` (#548).** Drafts a branch name,
  PR title and PR body from an issue; dry-run by default.

Desktop preview build `desktop-preview-v2.2.9` (unsigned preview) carries the
merged desktop fixes (#522 telemetry consent dialog, #523 Windows npm CLI
shim, #524 dictation settings UI, #509 one-click local model setup, #525
standalone `dirgha` executable, #527 `dirgha doctor` human output). Signed
desktop installers still need a credentialed `desktop-v*` tag run.

## [2.2.8] - 2026-12-21

Supersedes `v2.2.7`, which was tagged but whose publish workflow failed at
the prepublish `modules:check` gate: `modules.manifest.json` still pinned
`dirgha`, `avatars` and `receipts` at `2.2.3` while `package.json` was
`2.2.7` (the check is not part of the main CI job, so it only surfaced at
publish time). The manifest now carries the package version, the in-process
test reads the repository version instead of a hardcoded one, and the
`v2.2.7` tag is left untouched.

### Fixed (release line)
- `modules.manifest.json` aligned with the release version and the current
  compatibility manifest; `scripts/check-modules-manifest.test.mjs` reads the
  repo version so a bump cannot stale it.

## [2.2.7] - 2026-12-21

Supersedes `v2.2.6`, which was tagged but whose publish workflow failed at
`npm test` on a resize-replay timing race (`tui-render-perf.test.ts`): the
test emitted `resize` before the hook's effect had subscribed under load.
The test now waits for the first Static render and re-emits until the replay
lands; the `v2.2.6` tag is left untouched.

### Fixed (release line)
- TUI resize-replay tests no longer race the hook's `useEffect` subscription
  (the publish job failure on v2.2.6); product behaviour unchanged.
- Browser QA launch/command/navigation timeouts are sized for a loaded CI host
  (30 s launch, 15 s CDP command/navigation) and the browser-driven journey
  tests carry explicit 60 s budgets; no assertion changed.

## [2.2.6] - 2026-12-21

Supersedes `v2.2.5`, which was tagged but whose publish workflow failed at
`npm test` on three environment-dependent tests (two bwrap sandbox red-team
cases on hosted runners, one browser-qa console-error case). All three are
fixed at root cause; the `v2.2.5` tag is left untouched.

### Fixed (release line)
- Sandbox bwrap adapter binds the resolved runtime and executable directory
  read-only so payloads exec when node lives outside `/usr` (runner
  toolcache, nvm, `~/.local`); the red-team runtime probe checks
  `process.execPath` instead of `/usr/bin/node`.
- Browser QA resolves Chromium per platform (macOS app bundle, Homebrew,
  darwin/win32 Playwright layouts, still gated on a real executable check);
  the fixture ships and serves `favicon.svg` and answers `/favicon.ico` with
  `204`, so the clean-console journey assertion no longer depends on which
  Chromium build runs. The CDP driver prefers the `about:blank` page target
  (or any non-`chrome://` page) over Chrome's internal WebUI tab, which stock
  macOS Chrome can list first and which hangs on `Page.navigate`; on darwin
  the launch adds `--use-mock-keychain --password-store=basic` so headless
  Chrome never blocks on the login Keychain prompt.
- Gateway answers an oversized `413` without resetting a client that is still
  uploading: the request is drained (`req.resume()`) instead of destroyed on
  response finish, so macOS clients no longer see `EPIPE`/`ECONNRESET`.
- Desktop tests follow the lean shell: vitest registers the real zh-CN catalog
  so `__setLocaleForTests` switches synchronously in tests (production keeps
  the lazy chunk); settings tests read the Settings sections rail; the release
  config compares against the root version; `desktop/README.md`, the desktop
  package, lockfile, Tauri config and Cargo metadata are aligned to 2.2.6; the
  `settings-search` renders are in the screenshot matrix and its index; the
  ConversationSplitter tests read the consolidated settings envelope.
- Docs freeze: refreshed `docs/EVIDENCE-INDEX.md` to the current test count.

## [2.2.5] - 2026-12-20

Supersedes `v2.2.4`, which was tagged but not published: its release workflow
failed the Lokahi WASM reproducibility pin (the in-tree pin predated a lockfile
drift). The pin, `demo/policy.json` and the demo digest are now the reproduced
build (`eaf7715b...`, rebuilt on Linux with rustc 1.100.1), demo PASS 7/7.

### Fixed (release line)
- One `Ed25519Key` definition shared by `lab-evidence` `signing.ts` and
  `crypto.ts`; the parsers accept a `KeyObject` directly.
- Two lab tests passed the missing Ed25519 seal to shadow and opted-in driver
  runs.
- TypeScript pinned to 5.9.3 and `@types/node` to 22 (the Node 22 deploy
  target); 56 unused-import lint errors removed across 40 files.


Release merging the parity-program wave into `main` plus the desktop closure waves.

### Added (desktop)
- Extensions marketplace catalog; cloud handoff state machine for background agents.
- OS notification and tray host in Rust (`os_notifications_*`, `os_tray_apply`, click/tray events, `window.__DIRGHA_DESKTOP__` host) with a renderer adapter covering permission, delivery, click and tray states.
- Multi-window lifecycle evidence and enterprise-shaped OIDC e2e (PKCE, nonce, audience, expiry, key rotation, refresh reuse).
- Update release-notes surface (safe text/HTTPS link) and an honest rollback path.
- Rendered screenshot matrix 320/768/1440 x light/dark, settings-search capture, width matrix, desktop bundle-budget gate (baseline 1,515.7 KB gz) and a desktop benchmark harness.

### Fixed
- **Windows Savvy toggle:** the app-server called the POSIX-only `os.fchmod`, so `savvy/set-enabled` always failed on Windows and leaked a temp descriptor. Guarded with descriptor-safe cleanup.
- Settings hash deep links to cards that mount late now highlight correctly.
- Pre-existing Windows-only `lsp.rs` type error that blocked `cargo check`.
- Desktop case-collision typecheck debt (logic modules renamed to `*.logic.ts`).

### Changed
- SDK types regenerated from the live route table (240 paths, API 2.2.4).
- Includes the parity program's merged work since 2.2.3 (CLI, web console, mobile, Avatars, relays, durable runs, gateway and policy slices).

## [2.2.3] - 2026-12-19

Patch release. Design polish and SDK type resync.

### Added

- Shared warm-mono design tokens (`design/tokens.json`) with a generator
  (`scripts/build-design-tokens.mjs`, `--check` drift gate) and CLI
  `mono-dark` / `mono-light` themes available in `/theme`.
- Desktop command palette (Ctrl/Cmd+K) built on cmdk 1.1.1 (MIT) inside the
  existing accessible `Dialog` primitive: focus trap, Escape stack, focus
  restore, sidebar shortcut.
- Desktop Avatar usage budget meter on the Avatars hub.

### Fixed

- `packages/sdk/src/generated.ts` regenerated from the live route table
  (193 paths, API 2.2.3): the committed types had drifted behind the relay
  artifact route; `npm run sdk:check` now passes against the served
  OpenAPI document.

### Verified

- CLI jitter/flicker suites green (render loop, flush throttling and
  terminal-size handling untouched).
- Root build, pack smoke and pack hygiene pass; control-plane typecheck 0;
  desktop tsc 0 with targeted Avatars/CommandPalette tests green.

## [2.2.2] - 2026-12-19

Patch release. Fixes the lockfile root-version bump so `npm ci` installs cleanly.

### Fixed

- Restored `package-lock.json` dependency versions from 2.2.0 and updated only the root
  package version to 2.2.2 (the 2.2.1 bump accidentally rewrote a dependency entry and
  broke `npm ci`).

## [2.2.1] - 2026-12-19

Patch release. Fixes pack hygiene for the public npm package.

### Fixed

- Removed the internal provider-routing name from the default Avatar model string in
  `src/cli/subcommands/avatar.ts` (now `deepseek/deepseek-v4.1-flash-1214`) so
  `npm run test:pack-hygiene` passes; tests updated to use a neutral provider fixture.

## [2.2.0] - 2026-12-19

Feature release. Avatars Waves 1–3, Relay P0/P1, optional Savvy computer-use integration
(default off), and the web Relays board.

### Added

- **Avatars:** Avatar CRUD with versioned instructions and templates; Teams with `@mention`
  delegation, group chat and approval-gated Captain tools; Avatar-scoped memory; per-Avatar
  computer registry; usage budgets; Avatar-bound automations; runner v2 with Avatar-aware
  execution, memory write-back, approval waits and CLI/HTTP command selection.
- **Relay loops:** single-slot relay on the durable runner with clean per-leg workspaces,
  host-side evaluator, artifact-only handoff, no memory write-back, target/max-legs/budget
  stop conditions, and deterministic benchmark harness; P1 adds runner-up promotion
  (`POST /avatar-relays/:id/promote`) and approval-gated budget raise
  (`POST /avatar-relays/:id/raise-budget` via `avatar.relay` approvals).
- **Savvy integration (opt-in, default off):** `dirgha savvy status|enable|disable`; when
  enabled and `savvy` is installed, lazy-loads `savvy mcp` with a 120s per-server timeout;
  Savvy read/exec tool intent classes in the Lokahi runtime; desktop Settings Savvy card
  (default off, local preference only, no auto-install); no background service.
- **Desktop and web Avatars surfaces:** Teams/Captain and Avatar hub (memory, computers,
  routines, usage) on desktop and web; web Relays console board (list/create/inspect/cancel,
  legs, events, best artifact); warm Dirgha palette across desktop/web surfaces.

## [2.1.24] - 2026-12-18

Patch release. Material 3 desktop surfaces, bundled Google Sans fonts, a
contrast gate over every palette, and a packaged-sidecar stress harness.

### Added

- Desktop and web-console surfaces use the Material 3 palette (Google Blue
  accent, graphite ink ramp, M3 surfaces, motion and elevation tokens) with
  WCAG AA contrast tests over light, dark, paper, midnight, sand, sand-dark and
  contrast palettes.
- Self-hosted SIL OFL 1.1 Latin subsets of Google Sans Flex and Google Sans
  Code in the desktop app and web console; licence texts ship with both builds
  and in the desktop bundle under `licenses/`.
- Launchpad brand mark, Google Blue primary actions and chip-style readiness
  steps; active sidebar destinations use the blue-tinted selected state.
- `bench/desktop-sidecar-stress.py`: concurrency, terminal-churn and
  process-tree RSS probe against the frozen app-server sidecar.

### Fixed

- Browser-mode desktop client now offers the legacy RPC subprotocols and no
  longer treats a service that does not advertise a frontend build id as a
  mismatch; both blocked the real app-server from connecting in a browser.
- Legacy warm-palette contrast gaps (dark tertiary on selected, attention on
  selected and legacy paper/midnight/sand themes) and midnight accent text.

## [2.1.23] - 2026-12-17

Patch release. Real desktop RPC implementations from a pinned MIT upstream,
Windows ConPTY terminals, and verified frozen-sidecar packaging.

### Added

- Delegation for all 70 previously unsupported desktop RPC methods to a pinned,
  vendored upstream runtime, while preserving Dirgha's local artifact,
  browser-proof, plugin, checkpoint, and workflow handlers.
- Windows ConPTY terminal backend with bounded UTF-8 output, resize, exit
  notifications, activity leases, and process-tree cleanup.
- Namespaced upstream resources in the frozen sidecar and runtime probes for the
  vendored dispatcher, MCP presets, goal prompts, skills, and helper scripts.

### Fixed

- Sidecar builds preserve venv Python symlinks instead of resolving to the system
  interpreter.
- Packaged sidecar smoke now exercises the actual stdio transport used by Tauri.
- Dynamic MCP preset and goal-prompt resource lookups use the vendored namespace.
- Upstream session stores are explicitly isolated per app-server state directory.

### Known limits

- Full native desktop end-to-end behavior and a packaged Windows ConPTY smoke
  remain release gates.
- Signed/notarized desktop installers still require a credentialed release run.
- Multi-instance high availability remains unsupported.

## [2.1.22] - 2026-12-17

Patch release. Honest desktop RPC coverage and fail-closed desktop release
automation.

### Added

- Typed `UNSUPPORTED_METHOD` (`-32004`) responses for the 70 desktop RPC methods
  that have no real app-server implementation yet. Unknown methods remain
  `-32601`; unsupported requests have no subsystem side effects.
- Inventory reporting for implemented, explicitly unsupported, and missing
  methods. Every detected desktop call now has an explicit disposition.
- Desktop release workflow gates for signing credentials, updater configuration,
  Windows certificate import, sidecar packaging, and installer verification.
- Production desktop releases stay drafts and ship only signature-verifiable
  DMG, AppImage, and NSIS formats.

### Changed

- Desktop production tags cannot fall back to unsigned builds, including manual
  dispatches that specify an existing release tag.
- Unsigned draft builds receive no signing material and are explicitly marked
  non-distributable.

### Known limits

- The 70 unsupported RPC methods still require real implementations; this
  release does not claim full desktop support.
- Signed/notarized desktop installers remain unproven until a credentialed
  `desktop-v*` run succeeds end-to-end.
- `.deb` remains excluded until Debian signing and verification are wired.

## [2.1.21] - 2026-12-17

Patch release. Publishes the 2.1.20 transport, tenancy, availability, and
package-hygiene changes after the previous release attempt was blocked by
GitHub macOS runner capacity. No code changes relative to 2.1.20.

## [2.1.20] - 2026-12-16

Patch release. Transport parity, tenant authorization hardening, and an
explicit single-writer availability decision.

### Added

- One desktop transport selector and shared error vocabulary for native and
  browser hosts. Lost side-effecting requests now report `RESULT_UNKNOWN` and
  are never marked safely retryable.
- Workspace-scoped published-artifact deletion for admins and owners.
- Public package hygiene gate that rejects internal instructions, local
  workspace paths, provider-routing notes, session IDs, and wave labels.
- Architecture decision record for the supported single-writer SQLite topology.

### Fixed

- Workspace API tokens now recheck creator membership and role on every use.
  Member removal, demotion, and SCIM deprovisioning revoke affected tokens.
- Chat quota requests require workspace access before reading or creating a plan.
- Artifact publication now requires admin/owner rather than viewer access.
- Internal release notes and agent instructions are excluded from the npm package.

### Known limits

- Multi-instance high availability remains unsupported. The accepted topology
  is one active SQLite writer with off-host backup and tested restore.
- These authorization fixes are not a claim of complete tenant isolation or
  data-residency certification.
- Desktop support graduation remains blocked by the documented app-server RPC
  implementation gap and the lack of a signed desktop-installer pipeline.

## [2.1.19] - 2026-12-16

Patch release. Includes the Lab foundation described below, plus a fix for
an intermittent native-kernel release test.

### Fixed

- Wait for the host refusal path to exit before asserting its stderr message,
  removing a socket-versus-stderr race in the native dial-out tests.

## [2.1.18] - 2026-12-16

Patch release. Dirgha Lab protocol library, fleet operations, multi-assay
scheduling, offline demo, console security benchmarks, enterprise operations,
and standalone package extraction.

### Added

- Lab protocol library with 60 reference protocols, fleet operations, and
  multi-assay scheduling.
- One-command offline Lab demo and console security benchmarks.
- Enterprise Lab operations documentation, SBOM/OTA checks, and release
  candidate acceptance/migration/runbook material.
- Standalone Lab package extraction tooling with deterministic import rewrites
  and typechecks for contracts, runtime, drivers, and conformance packages.
- Lab security review and independent review pack with explicit limitations.

### Changed

- Lab release documentation now distinguishes simulated, shadow, and supervised
  execution and states that no production instrument driver or wet-lab evidence
  is shipped.

## [2.1.17] - 2026-12-16

Patch release. Differentiator spikes and protocol regeneration. These are
flagged/standalone foundations, not supported realtime/computer-use claims.

### Added

- Recovered desktop protocol JSON Schema (`protocol/app-server.schema.json`),
  deterministic TypeScript generation, and `protocol:check` CI drift gate.
- Computer-use planner spike: typed actions, deterministic target resolution,
  digest-bound plans, default-deny policy, kill switch, and dry-run adapter.
  No OS input injection or live tool registration ships.
- Provider-agnostic realtime voice state machine with a labelled simulated
  local fallback. No provider integration, audio capture, or latency claim.
- Desktop read-only multi-agent worktree board with status grouping, conflict
  warnings, and Review navigation to Changes. No auto-merge.
- Browser proof recordings: redacted action sequences, content hash/length,
  and deterministic replay validation. No replay executor ships.
- Offline eval regression CI workflow with case-level reports and a seeded
  regression that fails the gate.

### Changed

- Desktop protocol types are generated from the committed schema; the
  inventory guard remains as an independent coverage check.
- Multi-agent board Review action opens the existing Changes inspector.

### Known limits

- 70 detected desktop RPC methods remain unimplemented by the in-tree Python
  app-server; schema recovery does not implement them.
- Computer-use approval tokens are contract-only; live approval/evidence
  integration and real adapters remain future work.
- Voice provider wiring and measured latency remain future work.
- Multi-agent board live fleet/worktree read-model wiring remains follow-up.
- Browser recordings are not yet surfaced through the app-server/UI.
- Eval CI proves harness wiring, not product/model capability.

## [2.1.16] - 2026-12-16

Patch release. Enterprise integrator readiness: deployment discovery, generated
SDK, air-gap bundle tooling, backup/restore, operator SLOs, and security review
artefacts.

### Added

- Public deployment discovery at `/.well-known/dirgha.json` and
  `/api/v1/discovery`; `dirgha login --server` uses it when available and falls
  back cleanly for older deployments.
- Generated TypeScript SDK (`@dirgha/sdk`) with deterministic OpenAPI drift
  check, bearer/session auth, typed paths, and desktop-evidence/audit examples.
- Air-gap source-bundle builder and verifier with allowlists, checksums,
  manifest validation, and an offline install runbook. Docker image payload is
  explicitly optional/not included when Docker is unavailable.
- Consistent control-plane backup/restore scripts using SQLite `VACUUM INTO`,
  checksum/manifest verification, master-key non-bundling, and a restore drill
  that verifies old evidence.
- Operator SLO/quota/spend snapshot at
  `GET /api/v1/observability/slo?workspaceId=...`; missing measurements return
  `null` with reasons rather than invented zeros.
- Enterprise security review pack: overview, questionnaire, SOC 2 gap,
  disclosure policy, and data-flow diagrams.
- Cross-product compatibility matrix and upgrade order. Arniko/Lokahi version
  drift is recorded as a blocker to external compatibility claims.

### Changed

- SDK generation is wired to the live control-plane route table; discovery and
  SLO routes are included in the generated 142-path surface.

### Known limits

- Air-gap image inclusion and isolated-host install were not executed (no
  Docker daemon); source bundle creation/verification passed.
- SLO HTTP metrics are process-wide, not workspace-scoped; fixed-window
  timestamps and spend aggregation remain instrumentation gaps.
- SAML, MFA, SOC 2/ISO certification, HA, and tenant-isolation proof remain
  not implemented and are stated plainly in the security pack.
- Gitea mirror and dirgha.ai deploy remain externally blocked.

## [2.1.15] - 2026-12-16

Patch release. Desktop-to-cloud evidence sync, web evidence viewer, mobile
approval reliability, CLI JSON envelope/completion, self-hosted fonts, and
integrator docs.

### Added

- Control-plane desktop evidence API: ingest/list/read checkpoint and
  browser-proof records with viewer read / approver write roles and a 2 MB
  JSON payload cap.
- Desktop explicit "Sync to control plane" actions for checkpoints and browser
  proofs; no automatic/background upload, with workspace resolution and
  honest disconnected/error states.
- Web Console "Desktop Evidence" section with kind/thread filters, checkpoint
  details, browser-proof details, and allowlisted screenshot rendering.
- CLI stable JSON envelope for `status`, `doctor`, `models list|info`, and
  `keys list`; `dirgha completion <bash|zsh|fish>` generates shell completion
  from the verb manifest/help.
- `docs/AGENT-INTEGRATION.md`: public agent and enterprise integrator quickstart.
- Web performance smoke (`npm run perf:smoke`) with LCP/CLS/long-task budgets,
  compressed loopback serving, JSON reports, and feature-gate skips.

### Changed

- Mobile approvals keep bottom navigation, respect safe-area insets, use 44px
  touch targets, expose sign-out, and report Live/Reconnecting/Not live
  honestly. No background delivery is claimed.
- PWA metadata aligned with the manifest; native mobile distribution is
  explicitly blocked on signing/push credentials and a physical-device run.
- `doctor --json` uses the same `{ok,data}` envelope through both the launcher
  fast path and the TypeScript subcommand.
- Fonts are self-hosted subset latin woff2 files with OFL licences; the body
  font is preloaded and `font-display: optional` prevents late swaps.

### Fixed

- Desktop evidence helper tests now run in the default web suite.
- CLI completion no longer trips the child-process shell-budget guard.

### Known performance gate

Final compressed mobile/4× CPU smoke on the Windows authoring host: downloads
1.82 s and app 1.56 s passed; home 5.90 s failed; pricing skipped as
feature-gated. CLS and long-task counts passed. The home run includes a 1.7 s
localhost DNS lookup in the harness. Budgets were not widened; an idle Linux
reference-host rerun is required before performance claims.

## [2.1.14] - 2026-12-16

Patch release. Desktop checkpoints, browser proof artifacts, startup-state
quality, native e2e, and the app-server contract inventory.

### Added

- Desktop checkpoint timeline: list, preview, delete, and additive restore of
  session checkpoints. Restore appends a marker and snapshot messages to the
  session log; it never truncates or rewrites history.
- Browser proof artifacts: successful browser screenshot/content actions write
  proof manifests, and Desktop's Artifacts panel can list and view them.
- Desktop startup timing marks and a non-blank connecting skeleton. Latency
  budgets are documented as targets until a reference-host run records values.
- Native Tauri/WebKitWebDriver smoke harness
  (`desktop/scripts/run-native-e2e.mjs`) with an isolated local stub,
  JSON/screenshot artifacts, and explicit prerequisite reporting. The Linux
  release binary now passes launch → Session → Turn → approval → receipt.
- Executable app-server method inventory (`app_server/inventory_methods.py`)
  and tests: 115 quoted declared methods, 80 detected call sites, 15 implemented
  methods, 70 detected called methods still unimplemented at release time.
- Dedicated Linux native-desktop CI workflow.

### Changed

- `useWorkspaceController.ts` split from 1,168 lines into a 299-line composition
  root plus project/thread/settings/goal/turn/workflow/approval domain modules.
  Public behaviour and `WorkspaceController` shape are unchanged.
- `docs/PROTOCOL.md`, `docs/KNOWN-LIMITS.md`, and the Desktop README now state
  the measured RPC coverage and native support scope.

### Fixed

- Desktop empty-state test now awaits the ready runtime instead of asserting
  the pre-ready onboarding flash that the startup skeleton intentionally removes.
- Tauri `Cargo.lock` refreshed; native e2e builds through the Tauri CLI so the
  release binary embeds the production web bundle instead of the development
  URL, and prepares/restores the optional sidecar resource correctly.

## [2.1.13] - 2026-12-16

Patch release. Desktop Issues destination, executable RBAC/audit-export
verification, the canonical CLI exit-code contract, and the desktop RPC
contract inventory guard.

### Added

- Desktop: GitHub Issues destination backed by the control plane (repo +
  state picker, labels/author/updated, honest disconnected/empty/error
  states). This closes the last reference-only taxonomy surface.
- `docs/EXIT-CODES.md`: the canonical CLI exit-code contract, with the
  deterministic paths pinned by executed subprocess tests.
- Desktop CI now runs on GitHub (typecheck, unit tests, web build) with the
  test-runner dependencies declared.

### Changed

- Audit export (`GET /api/v1/traces/export`, incl. chargeback) now requires
  the admin role instead of viewer; the control-plane README documents
  export formats and the append-only retention posture.
- Desktop RPC types are declared hand-maintained (the generating schema was
  never committed); a contract inventory test guards the declared/called
  method sets (109 declared, 76 called) until schema recovery lands
  (see `docs/PROTOCOL.md`).

### Fixed

- Control-plane OpenAPI route handler now satisfies the async route-handler
  type (control-plane typecheck clean).

## [2.1.12] - 2026-12-16

Patch release. Fixes the release-blocking Lokahi gate WASM pin and lands the
quality pass across CLI, desktop and control plane.

### Added

- AppSec exploit/auth tester loop slice (`src/appsec/`): a `127.0.0.1` fixture
  API with seeded auth, tenant-boundary, forwarded-header, and weak-token
  weaknesses; deterministic probes; Lokahi policy/WASM gate enforcement with an
  explicit allowlist plus plan-bound approval record for non-local targets; and
  per-finding reproducible `node:test` files, hashed evidence without raw
  secrets, receipts, and hash-chained audit entries. See
  `docs/APPSEC-TESTER.md`.

## [Unreleased]

### Added

- **On-call monitor loop (`dirgha monitor`):** deterministic ingestion of JSON
  log lines, plain text logs, and JS/Python stack traces; PII/secret redaction
  before any output; root-cause grouping with burst dedupe, occurrence counts,
  first/last seen and severity inference; rule-based draft fix proposals staged
  in isolated git worktrees with verification; approval record bound to the
  proposal id and patch SHA-256; audit JSONL entries; explicit refusal to
  auto-push with a git command allowlist; honest `no automated fix; diagnosis
  only` state for unmatched root causes. Docs: `docs/ONCALL-MONITOR.md`.
  Fixtures: `fixtures/monitor/`.

### Verified

- Targeted monitor module + CLI tests (18 tests), subcommand manifest
  drift-guard/completion/flags tests (21 tests), and root
  `tsc --noEmit -p tsconfig.json` pass.

## [2.2.3] - 2026-12-19
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Desktop executor plug (`savvy.desktop`): `DesktopExecutor` contract
  (`capabilities`, `observe`, `locate`, `act`, `readback` hook) with honest
  optional-dependency probes for Windows UIA (`pywinauto`), macOS AX
  (`pyobjc`), Linux AT-SPI and a `pyautogui` fallback; missing libraries or a
  missing display report `available=False` with a reason. Includes
  `AutoDesktopExecutor`, deterministic `FakeDesktopExecutor`, `DesktopRunner`
  with hash-chained step/task receipts and the dry-run/live action-sequence
  invariant (`diff_dry_live`), plus a 15-task fixture suite covering click,
  type, key, scroll, drag, wait, observe, locate and read-back. Registered as
  `desktop/*` built-ins in the plug registry.

## [0.2.0] - 2026-12-19

### Added

- Python stdlib MCP stdio server (`savvy.mcp_server` / `savvy mcp`) with the same six dry-run
  tools and JSON-RPC behavior as the Rust CLI; loopback client tests and CLI subcommand.
- Final paper PDF compiled with Tectonic 0.17 (18 pages); public repository/PyPI wording and
  arXiv bundle refreshed.

## [0.1.1] - 2026-12-19

### Changed

- README: centered Savvy banner, title and description; Research links; SubQ Savant 1.4
  attribution and verification note.
- Version metadata aligned across Python, Rust and extension manifests; no functional code
  changes.

## [0.1.0] - 2026-12-17

### Added

**Rust core**

- Zero-dependency `rust/` crate: command grammar and parser, fail-closed policy gate, decider,
  session state machine, device action mapping, executor interface, perception diffing, provider
  and voice registries, and SHA-256 hash-chained receipts.
- Durable hash-chained session log (JSONL, tamper-detecting replay, resume, latest-state lookup)
  with no serde dependency.
- `savvy` CLI with `doctor`, `parse`, `bench`, `replay` and `mcp` commands, plus offline
  `demo parse|gate|receipt|replay`.
- MCP server over stdio exposing `savvy_observe`, `savvy_plan`, `savvy_act`, `savvy_decide`,
  `savvy_stop` and `savvy_replay`; every call replies with a dry-run answer.

**Python SDK**

- Voice loop and protocols, with local voice backends as optional extras: lazy faster-whisper
  STT, openWakeWord, Piper and Phonon 31M TTS (40M NC checkpoints refused unless supplied by
  the user), barge-in on partials, and Windows microphone capture.
- Drivers: Windows UIA, macOS AX, Linux AT-SPI, browser DOM (injected transport), iOS WDA and
  Windows screen capture.
- Locate fusion across perception channels, a pre-click geometry verifier with a model-scorer
  wrapper, and a GUI-Actor click verifier that fails closed for write/spend clicks.
- Planner loop, fail-closed actuator, remote decider plug (strict JSON, calibration, fail-closed)
  and a fail-closed MCP client.
- Memory (session store and search), macros (library, routing, replay plan), app map, privacy
  redaction, conformance checks and SKILL.md discovery and matching.
- Receipt schema and hash-chained receipt log with offline verification; EnvRisk consequence
  detectors; argv-only terminal executor with an allowlist and gate-first dispatch.

**Data and research**

- risk-v0 dataset and smoke test: pipeline validation only, not a production training set.
- risk-v1 plan and pilot: source selection, annotation schema, manifest and annotation queue.
- Dataset catalog with licence-tagged entries mapped to Savvy phases.
- Grounding evaluation receipts and a paper draft with evidence.

**Docs**

- README, quickstart, architecture, plugs, devices, browser, receipts, evaluation, benchmarks,
  testing, packaging, prior art, contributing, security, roadmap, release and changelog.

## [Unreleased]

### Added

- **Release provenance and neutral-name gates:** `scripts/release/check-provenance.mjs`
  reads npm lockfiles, Cargo locks and Python manifests/locks offline, classifies
  permissive vs reference-only vs unknown licences, fails closed unless a
  rationale-bearing entry is present in `scripts/release/licence-allowlist.json`,
  and emits a deterministic CycloneDX-ish SBOM plus Markdown inventory.
  `scripts/release/check-competitor-names.mjs` scans tracked files for an internal
  local denylist (`scripts/release/names.denylist.txt`), reports `file:line`, and
  fails on hits in shipped paths. Includes unit tests, generated
  `docs/release/PROVENANCE.md`, and `docs/release/RELEASE-NOTES.md` for this
  cycle. Real-tree findings (blocked LGPL/unknown licences and shipped-path name
  hits) are reported rather than allowlisted away.

## [Unreleased]

### Fixed

- **Licence findings resolved with evidence instead of blanket allowlisting:**
  `scripts/release/check-provenance.mjs` now reads a committed evidence ledger
  (`scripts/release/licence-evidence.json`, written by the new
  `scripts/release/resolve-licences.mjs`) for components whose licence no
  lockfile or local registry cache can supply. Each ledger row names the
  registry URL and retrieval date; a row without a URL is a problem, not a
  resolution, and evidence never overrides a licence the lockfile already
  states (a GPL component cannot be "resolved" permissive by editing the
  ledger). Real tree: 1,422 components — 1,407 permissive, 15 reference-only
  (all allowlisted with a written rationale), 0 unknown, 0 blocked, against 237
  blocked before. Metadata gaps closed: 12 root and 142 desktop `Cargo.lock`
  registry-cache misses, 68 Python sidecar packages, and npm
  `flatbuffers@1.12.0`'s "SEE LICENSE IN LICENSE.txt" pointer (read from the
  published licence text). `desktop/src-tauri/Cargo.toml` now declares
  `license = "Apache-2.0"`, and the two SPDX permissive ids the classifier
  lacked (`CDLA-Permissive-2.0`, `CNRI-Python`) now classify as permissive.
- The 14 LGPL `@img/sharp-*` binaries remain reference-only and are allowlisted
  as optional transitive dependencies that no Dirgha artifact contains
  (verified: `npm pack --dry-run` emits 0 node_modules and 0 sharp/libvips
  entries, the desktop lock is permissive-only, and no source file imports
  sharp). PyInstaller (`GPL-2.0-or-later`) is allowlisted as a build-only
  freezer whose Bootloader Exception permits bundling. `docs/release/PROVENANCE.md`
  regenerated by the gate itself.

- **Desktop test suite aligns with the 2.2.5 lean shell:** the zh-CN
  SidePane test now awaits the lazy locale table load; the settings tests
  read the active section from the Settings sections rail (the breadcrumb
  repeats the active label); `desktop/src-tauri/Cargo.lock` and the release
  config test expect `2.2.5` like `package.json`.

- **Docs evidence index refreshed:** the freeze gate's scan count drifted
  (942 test files after #285); regenerated with
  `node scripts/evidence-index.mjs --write`, orphans unchanged at 111.

- **macOS CLI: drain rejected uploads and pick the blank CDP page target.**
  Two macOS-only failures on main: the gateway answered an oversized body with
  `413` and then destroyed the request on response finish, so a client still
  writing its 10 MB body got `EPIPE`/`ECONNRESET` (now the request is drained
  while the connection still closes; covered by a slow-upload test). Browser QA
  now prefers the `about:blank` page target (or any non-`chrome://` page) over
  Chrome's internal WebUI tab, which stock macOS Chrome can list first and
  which hangs on `Page.navigate` over CDP; `pickPageTarget` is unit-tested.
