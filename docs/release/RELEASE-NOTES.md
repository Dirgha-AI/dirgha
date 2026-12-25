# Dirgha release notes — Unreleased cycle

Cycle: merged feature set on `main` through `f86262b3` (2026-12-20), plus the
release provenance gate added in this branch. This is a feature summary, not a
claim that every surface has live-provider or production hardware evidence;
each area lists what remains open.

## CLI, TUI and Git workflows

- **Stacked pull requests and guided review (`dirgha pr`).** `pr stack status`
  derives stacks oldest-to-newest from PR base refs; `pr stack restack` is
  dry-run by default and only applies with `--apply` (refuses dirty worktrees,
  aborts and stops on conflict). `pr review [--step]` walks a diff hunk by hunk,
  validates annotations and emits deterministic JSON + Markdown artifacts. The
  library-only bounded autofix loop takes an injectable fix proposer and
  approval gate, applies accepted patches with `git apply`, re-reviews and never
  pushes or commits.
- **Custom agents/commands and background agent dashboard** (`#214`), **session
  tree view, export matrix and share bundles** (`#211`), **message queue,
  steer, nested session tree and next-step cards** (`#217`), and **hunk-level
  diff review with accept/reject/partial apply** (`#213`).
- **Project knowledge surfaces** under `<repo>/.dirgha/`: deterministic
  `wiki build` with SHA-256 incremental rebuilds, knowledge cards, scoped rules
  with an activation gate, and path-scoped project memory (`#219`).
- **Memory growth and skill distillation** (`#175`), **lifecycle hooks,
  headless run contract and completion installer** (`#174`), **observability
  and cost surfaces** (`#185`), and **deny-wins permission rules, decision
  audit and mode enforcement** (`#121`).
- **TUI render performance and replay:** startup timing with a deterministic
  first-draw budget, per-turn footer with explicit unknown usage, incremental
  Markdown parsing, resize replay and a reduced-motion toggle (`#171`).
- **Release and migration captain (`dirgha release`)** (`#152`): dry-run
  planner for next version, changelog, migration checklist, risk flags and
  rollout steps; approval-gated actions are bound to an exact target/version and
  never auto-tag, push, publish or deploy.

**Remains:** autofix never commits or pushes by design and still needs a human
to run the reviewed patch; stack reorder is not exposed by the app server; the
knowledge/wiki/rules surfaces are file-backed and local-only; `dirgha release`
approvals are local records and approved steps still require a human to execute
the printed command.

## Desktop app

- **Identity and device-session panel (DESK-01, `#233`):** Settings → Identity
  & access reads account, memberships, paired devices and tokens through an
  injectable client, with explicit loading/not-signed-in/unconfigured/unavailable
  states, fail-closed malformed-response handling, real switch/revoke/sign-out
  actions, and 320/768/1440 width coverage.
- **OIDC SSO (DESK-28, `#232`):** authorization-code + PKCE flow with state and
  nonce validation, loopback redirect, JWKS signature verification, refresh and
  sign-out; proven against a local fake IdP over real sockets.
- **Organization → project → workspace scope selector (DESK-03, `#231`)**, with
  per-workspace persistence and honest offline/unreachable phases.
- **Extensions manager (DESK-22, `#235`):** list, install from a
  `dirgha.extension/1` manifest or host-picked package, enable/disable,
  capability consent and update/remove; fail-closed without a registry/native
  bridge, and the renderer never installs, imports or executes extension code.
- **Worktree lanes and stacked-PR view (`#229`)**, **enterprise surfaces over
  the control plane (`#206`)**, **notification center, approval deep links and
  tray model (`#205`)**, **artifacts and media browser v2 (`#202`)**, and
  **browser-use preview with agent control (`#201`)**.
- **Per-hunk diff review and `git/apply-hunk` (`#123`)**, **multi-tab editor
  workbench v2 (`#173`)**, **command palette v2 action registry (`#125`)**,
  **plan mode review artifacts with a fail-closed gate (`#203`)**, **multi-window,
  multi-root and crash recovery (`#204`)**, and **onboarding checklist, update
  channel and 3-width QA matrix (`#208`)**.
- **Savvy opt-in bridge to CLI config over local RPC (`#119`)**, replacing a
  disconnected localStorage value with the CLI's real `savvy.enabled`
  preference and explicit fallback messaging.
- **Linux AppImage first-run and state path:** the AppImage needs FUSE 2
  (`fusermount` from `libfuse2`; on Debian 13 trixie the package is
  `libfuse2t64`). Without it, run the AppImage with
  `--appimage-extract-and-run`. The app-server state directory resolves to the
  per-user data directory
  (`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state`) instead of the
  process working directory, so the sidecar starts from the read-only AppImage
  mount and state persists across launches.

**Remains:** OIDC is verified against a local fake IdP, not a live provider;
the control plane still has no organization or project entity, which the scope
selector copy states rather than inventing; stack order in worktree lanes is
read-only; the extensions manager depends on a native bridge/registry for live
operations; enterprise/browser-use surfaces are injectable-client tested, not
validated against every external deployment.

## Control plane, enterprise and identity

- **Priority, fairness, quota and capability scheduler** (`#135`), **durable
  wait/signal and approval waits without attempt burn** (`#131`), **durable
  outbox and idempotency keys** (`#127`), and **control-plane enterprise
  surfaces** (`#206`).
- **Dirgha Approvals canonical center, CLI, adapters and audit (UN4, `#144`)**;
  **Dirgha Guard canonical decisions, explain traces, decision log and
  adapters (UN6, `#137`)**; **shared spend authority with reserve/commit ledger
  and offline verifier (PAY1, `#133`)**.
- **Dirgha ID module with `did:key`, trust store and CLI (`#134`)**,
  **canonical UN3 receipt, ledger and Merkle checkpoint (`#140`)**, **typed step
  contract and versioned checkpoints (MO1, `#143`)**, **context compaction v2
  with anchored progress ledger (MO2, `#128`)**, and **canonical module
  manifest, `dirgha modules` CLI and release-train docs (`#139`)**.

**Remains:** durable control-plane primitives are exercised by targeted suites
and fixtures, not a long-running multi-tenant deployment; org/project entities
are still absent from the control-plane data model; approval/guard adapters
depend on the caller wiring the canonical checker and audit sink.

## Agents, Avatars, integrations and safety

- **Avatar templates and orchestration:** 12 pre-built engineering templates
  (17 total, `#124`), multi-slot swarm relay orchestration (AV2, `#126`),
  connected devices registry with SSH import and remote transport (AV4, `#130`),
  mid-task model switching, role models and per-step cost ledger (`#132`), and
  the Engineering Chief of Staff digest (`#156`).
- **Integrations and automation:** connector adapters and event-triggered
  Avatar routines (`#141`), unified Runner + Sandbox adapter and durable runner
  (`#197`), sandbox adapter v2 and runner wiring (DI6, `#129`), isolated
  subagent workspaces with steer/cancel lifecycle and worktree arena (`#146`).
- **Safety and quality loops:** dry-run coverage for risky flows, global guard
  and soak harness (`#199`); on-call log triage with approval-gated fix loop
  (`#150`); CI failure diagnosis and approval-gated fixup staging (`#142`);
  local auth/tenant probe loop with evidence and approval gate (`#148`); AV10
  optimizer loops for benchmark hill-climbing, DB/schema audits and
  Kubernetes/Terraform right-sizing (`#160`).

**Remains:** remote-device transports and connectors need real credentials/hosts;
avatars and digests report unavailable sources explicitly rather than inventing
data; optimizer and triage loops stage drafts and never push or deploy; soak
coverage is bounded by the test runtime; benchmark improvements are accepted
only above the measured noise floor.

## Lab and science

- **LB1 driver adapter boundary and SiLA 2 fixture adapter (`#162`)** with the
  clean-room `Sila2Driver` protocol client and honest unavailable PyLabRobot
  probe; physical actions require explicit supervised opt-in.
- **Deterministic workcell twin (`#170`)** with injected clock/RNG, fault
  matrix, hash-chained traces and golden snapshot replay; reports always carry
  `simulated: true`.
- **Lab ops depth (`#176`)** for persistent campaigns, constrained search,
  scheduler claims and fleet drill; **standards adapters, SDK surface and
  dry-run release tooling (`#189`)**; **hardened evidence and fleet trust
  (LB4, `#122`)**.

**Remains:** the twin is explicitly not a physics-validated model; SiLA 2 is
fixture-backed, with no real hardware or live network run; physical execution
remains opt-in and gated.

## Mobile

- **Offline outbox and replay-safe request queue (`#192`)**, **voice dictation,
  share intents and file attachments (`#190`)**, **network/SSE resilience and
  mobile run/diff views (`#184`)**, and bundled local console with pinned
  patched Capacitor (`#120`).

**Remains:** mobile work is validated by unit/component suites and web builds,
not a device farm or store submission.

## Release, supply chain and provenance

- **New `scripts/release/check-provenance.mjs`** reads npm lockfiles, Cargo
  lockfiles and Python manifests/locks offline; classifies permissive vs
  reference-only vs unknown; fails closed unless a reference-only/unknown
  licence is allowlisted with a written rationale in
  `scripts/release/licence-allowlist.json`; emits a deterministic CycloneDX-ish
  JSON SBOM and a Markdown inventory table. Missing lockfiles are reported, not
  fatal.
- **New `scripts/release/check-competitor-names.mjs`** scans tracked files for
  an internal local denylist (`scripts/release/names.denylist.txt`, not product
  copy), reports `file:line`, and fails on hits in shipped paths while reporting
  non-shipped/internal hits separately.
- **`docs/release/PROVENANCE.md`** generated summary (sources, counts,
  reference-only list with rationale, unknown list, permissive inventory, and
  borrowed-code NOTICE pointers), **unit tests** for both gates, and this
  release-notes file.

**Real scan findings (not silenced):**

- `check-provenance` exits 1 on this tree: 1,442 components — 1,205 permissive,
  14 reference-only (LGPL/`sharp-libvips`/`sharp` platform packages, plus mixed
  `Apache-2.0 AND LGPL-3.0-or-later` sharp entries) and 223 unknown/missing
  licence (offline Cargo registry cache misses and Python lock packages whose
  lockfile carries no licence metadata, plus the desktop crate without a
  declared licence). Four canonical manifests (`poetry.lock`, root
  `pyproject.toml`, `requirements.txt`, `uv.lock`) are absent and reported.
  None of the blocked components is allowlisted.
- `check-competitor-names` exits 1 on this tree: 127 hits in shipped paths
  (mostly vendored upstream app-server source comments/docs, plus product code,
  docs and extension comments) and 14 hits in non-shipped paths (credits,
  third-party notices and release docs). The denylist is internal release
  tooling.

**Remains:** resolve the offline Cargo registry cache and Python licence
metadata (or add reviewed, rationale-bearing allowlist entries); remove/replace
the LGPL `sharp-libvips` transitive platform binaries or obtain explicit
written approval; scrub or explicitly policy-classify competitor product names
in shipped code/docs/vendored upstream text; `cargo-deny`, `cargo-audit`, Syft
and cosign are still not installed on this host, so the existing supply-chain
policy and signing steps remain unverified here.
