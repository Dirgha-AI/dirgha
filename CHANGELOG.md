# Dirgha CLI - Changelog

## [Unreleased] - 2026-12-19

### Added

- Dirgha Design token source of truth: `design/tokens.json` v1.1.0 now carries
  the shared semantic set (light/dark + optional palettes with surface, text,
  border, status, focus ring and elevation; typography stacks/type scale/
  weights/tracking; spacing scale; radius; motion; focus ring geometry;
  layout) while keeping the existing CLI warm-mono roles and `mono-dark` /
  `mono-light` themes working.
- Generator now emits `desktop/src/styles/generated-tokens.css` alongside
  `src/tui/mono-theme.generated.ts`, with a `--check` drift gate over both
  outputs.
- `scripts/design-conformance.mjs` gate and
  `src/tui/__tests__/design-conformance.test.ts`: validates token shape,
  generated-file drift, WCAG AA contrast (4.5:1 text, 3:1 UI/focus) across all
  palettes and CLI mono themes, and scans desktop/CLI sources for raw colours
  with documented exceptions.
- `docs/DESIGN.md` documents the single source, how CLI/desktop consume it,
  and the adapter contract for the web console, Dirgha Mail and Dirgha Health.

### Changed

- Desktop `tokens.css` now imports generated tokens and keeps only base
  element styles; palette/type/spacing/radius/motion/focus/elevation values
  come from `design/tokens.json`.
- Replaced remaining raw colours in desktop shared styles (`webShell`,
  `App`, `SettingsDialog`, `Inspector`, `ConfirmDialog`, `SessionRow`) with
  semantic tokens.

### Verified

- `node scripts/build-design-tokens.mjs --check` green.
- `node scripts/design-conformance.mjs --check` green (7 palettes, 518
  contrast pairs, 305 source files scanned, 5 documented exceptions).
- Targeted CLI design/mono-theme tests and desktop token/shell-state tests
  green; root `tsc --noEmit -p tsconfig.json` clean.
## [Unreleased]

### Added

- Typed workflow/step contract (`src/workflow/`): runtime-validated step
  inputs/outputs, deterministic topological execution order, memoization keys
  so completed steps never re-run on resume, retry/timeout/approval hooks, and
  a deterministic trace (golden trace test).
- Versioned checkpoint envelope (`dirgha.checkpoint`, v2) with SHA-256
  integrity checksum, in-memory v1 migration, and fail-closed named errors for
  unknown/newer versions or tampered payloads.

### Changed

- Session checkpoints now write the checksummed v2 envelope and verify it on
  restore; legacy flat v1 checkpoint files still restore after upgrade. The
  desktop checkpoint reader accepts both formats and verifies the v2 checksum.
- Added `docs/architecture/WORKFLOW-CHECKPOINTS.md`.
- Dirgha Receipts (`src/receipts/`): one canonical `dirgha.receipt/v1`
  receipt format (RFC 8785 JCS, SHA-256 payload binding, Ed25519 signature,
  key-id trust resolution) with offline emit/verify, strict `ingest` profile,
  replay guard and a resolver callback seam for Dirgha ID.
- Hash-chained ledger entries (`dirgha.receipt-chain-entry/v1`), RFC 6962
  Merkle inclusion/consistency proofs, signed epoch checkpoints
  (`dirgha.receipt-checkpoint/v1`) with previous-checkpoint linking and an
  optional anchor hook, plus tamper/truncation/reorder detection.
- Adapter layer for existing Dirgha decision receipts, evidence bundles and
  audit-log chains, legacy receipt dialects, cross-format conformance vectors
  (`src/receipts/vectors/receipts-v1.json`), and `dirgha receipt verify` with
  JSON output and an honest `legacy-unchecked` state.
- `docs/receipts.md` documenting the format, trust hook, ledger/checkpoint
  verification, adapters, CLI and limitations.

### Verified

- Targeted receipt/ledger/adapter/vector/CLI suites green; root
  `tsc --noEmit` clean.
- **Dirgha ID identity module (`src/identity/`, `dirgha identity`):** one
  Ed25519 identity implementation: W3C `did:key` encode/decode and DID
  Document expansion, key generation/import/export (raw/hex/base64/PEM), key
  fingerprint and deterministic `ed25519-…` key id helpers, `dirgha.trust-store/v1`
  trust store with `active`/`retired`/`revoked` status, validity windows,
  rotation chains and revocation records (compatible with the shared receipt
  trust-store shape), provider-agnostic hardware attestation hook with honest
  unavailable state, RFC 8785 JCS + Ed25519 signed identity documents with
  offline verification, and module adapters (`hostKeyAdapter`,
  `scienceTrustStoreAdapter`). CLI verbs: `show`, `list`, `create`, `import`,
  `export`, `verify`, `rotate`, `revoke`, `attest` with `--json` envelopes.
  Conformance vectors in `src/identity/vectors/identity-v1.json`; docs in
  `docs/identity.md`.
- Sandbox adapter v2 capability matrix with five tiers (`off`, `bwrap`,
  `seatbelt`, `landlock-stub`, `windows-unavailable`), per-tier capabilities
  (FS isolation, network deny, pids/memory caps, seccomp, snapshot), and honest
  runtime `available` + `reason` via `describe()` / `getSandboxCapabilityMatrix()`.
  Unknown adapter names, platforms and tiers fail closed.
- Hardened Linux bwrap adapter: read-only host FS (`--ro-bind / /`), writable
  workdir only (refuses host root), private `/tmp`/`/proc`/`/dev`,
  `--unshare-net` by default, seccomp-BPF filter (x86_64/aarch64), and cgroup v2
  `pids.max`/`memory.max` caps with a `--block-fd` attach gate where available.
  Availability probes both the binary and a real namespace round-trip.
- Durable runner `CommandExecutor` sandbox wiring: `--sandbox-mode` /
  `DIRGHA_SANDBOX_MODE` (`off` default, `auto`, `strict`), network denied by
  default, clean environment for sandboxed runs, and `sandbox_unavailable`
  fail-closed result when no usable adapter exists (never silently unsandboxed).
- Sandbox security red-team suite (`src/safety/sandbox/__tests__/sandbox-redteam.test.ts`)
  and machine-readable report (`docs/security/sandbox-redteam-report.json`):
  host FS read/write isolation, metadata/external/loopback egress denial,
  `/proc`/`/sys` restrictions, ambient secret/env exfiltration denial, seccomp
  syscall blocking, bounded cgroup fork/memory caps, crash/timeout/abort orphan
  cleanup, and unknown/strict-unavailable fail-closed checks. Real-process cases
  skip honestly with the adapter's unavailable reason.

### Changed

- Runner `CommandExecutor` in `auto`/`strict` mode runs commands through the
  bwrap sandbox adapter instead of a host spawn; `off` remains the direct-spawn
  developer profile.
- Hardened bwrap (CLI and runner) to start from an empty tmpfs root with only a
  minimal read-only runtime instead of `--ro-bind / /`, so host paths such as
  `/etc/passwd`, `/root`, `/sys` and host `/tmp` are absent; root is remounted
  read-only, capabilities are dropped, and cgroup caps are applied through a
  shell trampoline that enters the capped cgroup before bwrap forks (fixing a
  post-spawn race that let children escape pids/memory limits). Memory caps
  also disable swap for the cgroup.
- `docs/safety.md` documents per-tier sandbox guarantees and limits honestly
  (bwrap is process-level, not VM-grade; VM-tier evidence is separate).

### Verified

- Targeted sandbox tests: capability matrix, unknown-adapter fail-closed,
  bwrap hardening/seccomp/cgroup lease, bwrap integration (FS/network/seccomp),
  DI9 red-team suite (11 cases), runner sandbox policy/wiring, secret/env
  hygiene, and root tsc.
- Context compaction v2 (`src/context/compaction.ts`): threshold, overflow,
  and manual `/compact` share one contract that preserves the system prompt,
  a SHA-256 tool-schema digest, and an anchored structured progress ledger;
  results report `tokensBefore`, `tokensAfter`, `tokensSaved`, and trigger.
  Summariser failure falls back to the anchored ledger rather than a
  prose-only summary. `buildResumeContext` builds a fresh-agent resume
  context from summary + ledger alone.
- Anchored progress ledger (`src/context/progress-ledger.ts`): schema-versioned
  `progress.json` (`~/.dirgha/progress/<sessionId>/progress.json`) holding
  goal, constraints, decisions, artifacts, next step, and open questions.
  Deterministically updated by `runAgentLoop`, written atomically, survives
  restart, and rejects malformed or unknown-version documents.
- REPL `/compact` now performs a real forced compaction using the same
  contract and rewrites the live history; `dirgha compact` validates the
  session ledger and records trigger, token accounting, and ledger snapshot
  in the session log.
- Architecture note: `docs/architecture/CONTEXT-COMPACTION.md`.

### Verified

- Targeted vitest suites for compaction v1/v2, progress ledger schema and
  restart, and agent-loop ledger updates; root `tsc --noEmit` clean.
## [Unreleased] - 2026-12-19

### Added

- Desktop command palette v2: a central command registry (`desktop/src/features/navigation/commands.ts`) with 60+ real actions covering destinations, settings sections, thread actions (new/fork/rename/archive/delete), appearance and theme controls, transcript modes, review-panel tabs, copy/open helpers and server restart, each with availability and a disabled reason when unavailable.
- Palette shows fuzzy-scored actions, destinations and settings with keybinding hints (Ctrl/Cmd+N, Ctrl+O), recent commands and recent Sessions, an empty state, and a compact layout down to 320 px.
- Rename Session dialog reachable from the palette; palette opens over Settings and can switch Settings sections while open.

### Verified

- `cd desktop && npx vitest run src/features/navigation/commands.test.ts src/features/navigation/CommandPalette.test.tsx` (19 tests) and `npx vitest run src/App.test.tsx -t "command palette"` (2 tests) green.
- `cd desktop && npx tsc --noEmit` clean.
## [Unreleased]

### Added

- **CI failure triage loop** (`src/triage/`, `dirgha triage ci`): deterministic
  offline analyzer for GitHub Actions, compiler, test, lint and build failure
  logs with grouped diagnoses, bounded redacted excerpts and honest `unknown`
  states; isolated-worktree fixup staging with rule-based/scripted fixers;
  approval-record gate bound to fixup id, branch, commit and diff digest; local
  fast-forward apply only; strict JSONL audit entries; no push/network calls
  (`docs/CI-TRIAGE.md`).
- **Avatar relay AV2 multi-slot swarms:** relay loops now support `mode: "swarm"`
  with 2–8 parallel lanes (`slotCount`, `maxConcurrentLegs`), lane rows in
  `avatar_relay_slots` (schema migration with forward-only status widening),
  tiered targets/directions (`tight`/`medium`/`bold`, round-robin), lane-scoped
  clean runner workspaces and lane checkpoint metadata, deterministic fan-in
  selection (score, then lower slot index, then artifact hash, then leg id) with
  `relay_swarm_fanin` events, shared budget/stop handling across lanes, and
  swarm-aware cancellation and promotion.
- **Relay approvals and inspection routes:** approval-gated start
  (`requireStartApproval` on create, `avatar.relay` `start`), approval-gated
  apply (`POST /avatar-relays/:id/apply`, writes the best artifact once into a
  local/worktree computer root or approved root path, journals `best_applied`),
  approved raise-budget resuming idle swarm lanes, and `GET
  /avatar-relays/:id/lanes`, `/lanes/:slotIndex`, `/slots`, `/events` routes.
- SDK types regenerated from the live OpenAPI route table (198 paths, API 2.2.3).

### Tests

- New `relay-swarm.test.ts`: 3-lane isolated-workspace runner run, deterministic
  fan-in in normal and reversed completion order, budget stop and approved
  raise-budget resume, start/apply approval gates and replays, cancellation and
  workspace/RBAC/CSRF scope checks. Existing relay P0/P1/runner tests stay green.
- UN10 hero wedge demo (`npm run hero-demo`, `scripts/hero-demo.mjs`): runs
  offline from a fresh temporary HOME and temporary git repository with a
  deterministic scripted provider — offline `dirgha demo` proof, `dirgha init`,
  an Avatar team from the `code-review-lead` / `ci-triage-engineer` /
  `release-captain` templates, a policy-gated write + shell task with harness
  `approve_once` approval and audit entries, real diff + `node --test`
  verification, canonical decision receipts verified offline with
  `dirgha evidence verify`, and Avatar usage/budget cap state. Targeted test
  `npm run test:hero-demo`; path and honest limits in
  `docs/DEMO-GOVERNED-TEAMMATES.md`.
- `src/modules/abundance/index.ts`: type-only imports marked `type` so Node's
  built-in TypeScript transform can load the module graph without a build step.
- Twelve engineering Avatar templates across four pillars, bringing the
  built-in catalogue to 17 alongside the original five: Ship & Verify
  (`code-review-lead`, `verification-engineer`, `ci-triage-engineer`),
  Optimize & Research (`performance-engineer`, `data-infra-engineer`,
  `platform-optimizer`), Secure & Test (`supply-chain-reviewer`,
  `appsec-tester`, `browser-qa-engineer`) and Operate & Coordinate
  (`oncall-monitor`, `migration-captain`, `chief-of-staff`).
- CLI `dirgha avatar create --template` now accepts all 17 template ids and
  lists them in help; the desktop picker continues to load the catalogue from
  the API and is covered by a multi-template picker test.
- Registry consistency tests cover unique ids, field bounds, capability
  vocabulary, approval/verification discipline, and absence of placeholder or
  competitor wording.
## [Unreleased] - 2026-12-19

### Changed

- **Lab trust hardening (LB4).** Ed25519 (`ed25519-v1`) is now the default
  signing scheme for campaign evidence, shadow/supervised/campaign runs, fleet
  release manifests and audit exports. Sealing or exporting without a valid
  Ed25519 key fails closed.
- **Behavior change:** unsigned `unsigned-dev` evidence/audit exports are
  rejected by default everywhere. `verifyCampaignBundle`, SDK
  `verifyEvidenceFile`, `dirgha lab verify`, the Lab console and the Lab module
  require explicit opt-in (`allowUnsigned: true`, CLI `--allow-unsigned`, or
  console `--allow-unsigned`); accepted unsigned artifacts are labelled
  development-only (`trust: "unsigned-dev"`). Existing development tests and
  reference requests that assumed unsigned defaults now pass an explicit
  `{ scheme: "unsigned-dev" }` seal or an Ed25519 key.
- Fleet releases now use Ed25519 signatures instead of shared-key HMAC.
  Legacy `hmac-sha256-dev` sealing/verification requires explicit
  `allowLegacyHmac: true` (CLI `--allow-legacy-hmac`) and remains
  development-only. Fleet CLI env vars changed to
  `DIRGHA_FLEET_PRIVATE_KEY(_FILE)` / `DIRGHA_FLEET_PUBLIC_KEY(_FILE)` /
  `DIRGHA_FLEET_TRUST_STORE`; keys can also be passed as flags.

### Added

- Offline Ed25519 trust store (`dirgha.lab.trust-store/1`) with `active`,
  `retired` and `revoked` keys plus validity windows for key rotation, shared
  by evidence, fleet and audit verification (`validateTrustStore`,
  `resolveTrustedEd25519Keys`).
- Optional `key_id` bound into campaign receipts, fleet release envelopes and
  signed audit manifests.
- Signed audit exports (`exportAuditLog(..., { signingKey, keyId })`) with an
  `anchorHook` that binds an external anchor record to the manifest digest;
  `verifyAuditExport` checks signature, trust store and anchor binding.
- Offline verifier CLI `dirgha-lab-verify` (`auto|evidence|fleet|audit`) plus
  `dirgha lab verify` options `--public-key`, `--trust-store`, `--key-id`,
  `--hmac-key` and `--allow-unsigned`.
- LB4 tests: tamper/reorder/truncate matrix, unsigned rejected by default,
  explicit development opt-in, trust-store rotation/revocation, deterministic
  Ed25519 vectors, and cross-verification of evidence/fleet/audit with domain
  separation.
- Documentation: `docs/lab/TRUST-AND-VERIFICATION.md` and updated Lab
  READMEs/operations guides.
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

### Tests

- Added `tests/permissions/{rule-matrix,deny-wins,audit-log,approval-bus,
  plan-mode.integration}.test.ts`; updated legacy approval-bus and TUI prompt
  tests for the new decision semantics.
## [Unreleased]

### Security

- **Mobile shell loads the console locally instead of remote content at the
  app origin.** `mobile/capacitor.config.json` no longer sets `server.url`
  (it previously loaded `https://dirgha.ai/app` in the WebView); `allowNavigation`
  is empty and `androidScheme` stays `https`. Capacitor packages are pinned at
  or above the patched `7.6.9` release (GHSA-rvm3-566m-v7fv / CVE-2026-103922
  covers `7.0.0`–`7.6.8`): `@capacitor/core|android|ios|cli` `^7.6.9`,
  `@capacitor/splash-screen` `^7.0.5`, `@capacitor/status-bar` `^7.0.6`.
- `mobile/scripts/sync-web.mjs` (`npm run sync:web`) bundles a built
  `dirgha-web` dist (tag `v0.1.24` or later) into `mobile/www`, refusing an
  app shell that loads remote scripts or styles; generated files are
  git-ignored. `mobile/scripts/verify-config.test.mjs` (`npm run verify:config`)
  guards the no-remote-URL, empty-allowNavigation, no-cleartext and patched-
  version contract. `mobile/README.md` documents the local-bundle build.
### Fixed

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

- `dirgha login --server <url> --token <token>` as the primary enterprise /
  self-hosted control-plane sign-in (`--url` remains as an alias, conflicting
  values are rejected), with next-step guidance after sign-in.
- `GET /api/v1/openapi.json` on the control plane: a deterministic OpenAPI
  3.1 description generated from the live route table, so integrators can
  generate clients without reading server source.
- `GET /api/v1/github/issues?repo=owner/name&state=open|closed|all` on the
  control plane, reusing its existing GitHub token handling (pull requests
  are filtered out; disconnected state is reported, never an error).
- Desktop: a Notifications settings section (machine-local toggles for
  approvals, task completion, errors and sound) and live hosted-message
  quota in Usage settings when a control plane is connected.
- Single-VM deployment kit under `deploy/compose/` (one container, named
  volume, healthcheck) for integrators who do not need a cloud template.
- Rewritten `docs/ARCHITECTURE.md`, decision records under `docs/adr/`, and
  `docs/PROTOCOL.md` recording the desktop contract state honestly.

### Changed

- CLI flag parsing is strict about unknown flags: an unrecognised `--flag`
  no longer consumes the following token (usually the prompt). Known value
  flags are enumerated from the commands that read them; unknown flags on
  the prompt path warn on stderr and are ignored.
- `scaffold`, `science` and `lab` now answer `--help` (every top-level verb
  does).

### Fixed

- Release WASM pin: `extensions/firefox-mv3/lokahi_gate.wasm` (and its plugin
  copy) re-pinned to the reproducible build of current source
  (`scripts/build-wasm-reproducible.sh`, sha256 `f2f33592…`). The demo policy
  digest and receipt digest/chain head were re-baselined to match; every
  demo verdict is unchanged. This blocked the 2.1.11 publish workflow, which
  is why this patch release exists.
- Desktop test runner dependencies (`vitest`, `jsdom`) are now declared, and
  a desktop CI job runs typecheck, tests and the web build.

## [2.1.11] - 2026-12-16

Patch release.

### Added

- Eval harness (`src/eval/`): strict JSON suite manifests, a sequential
  runner with token/cost/wall-clock budgets, trajectory records persisted as
  redacted JSON Lines and revalidated on read, reproducibility fingerprints,
  report diffing, and a baseline-vs-candidate gate (`smoke`/`release`/`rsi`
  presets) with exact McNemar statistics. `dirgha eval` exposes `run`,
  `gate`, `report` and `replay`. Offline SWE-Bench Lite and Terminal-Bench
  loaders/runners sit behind an injected executor; no benchmark results are
  claimed. See `docs/eval-harness.md`.
- Dirgha Lab: foundation contracts for protocols, experiments, observations,
  outcomes and instrument capabilities; a lab compiler, digital twin and mock
  runtime with deterministic traces and fault injection; signed campaign
  evidence (HMAC/Ed25519 receipts) with an opt-in fail-closed physical-lab
  module (stop/estop priority); an Opentrons shadow driver and a no-actuation
  shadow workcell runner; simulated liquid-handler/plate-reader drivers,
  thermostability assay QC and approval-gated supervised assay execution;
  random/grid/kernel-UCB optimization with deterministic benchmarks and
  budgeted campaign orchestration; the public `@dirgha/lab-sdk` and
  `dirgha lab` CLI with an offline reference workcell; a driver conformance
  kit with shared result validators; protocol-pack review/bundling with
  SHA-256 reviews and driver certification records verifiable through a
  local registry.
- Mock billing provider for local development and CI
  (`DIRGHA_BILLING_MOCK=1` plus a mock webhook secret): network-free checkout,
  subscription and webhook flow with HMAC verification and bounded terms.
  The real Stripe/Razorpay rails are unchanged; mock mode is disabled
  whenever real provider credentials are configured and is not a payment path.
- DeepSeek Harness (`dsh` 0.3) plugin refresh
  (`plugins/dsh-plugin-dirgha`): current bundle manifest and hook contracts,
  a package-local WASM gate, fail-closed tool decisions, and secret masking
  in workflow steps without mutating host-owned messages.
- `DEEPSEEK_BASE_URL` override for self-hosted DeepSeek-compatible gateways;
  explicit provider configuration still wins.

### Fixed

- `dirgha login --provider=<id>` now resolves every registered provider
  (including DeepSeek) through the canonical provider registry instead of a
  stale subset map; provider key aliases store under the canonical name.
- First-run setup handles closed/EOF input and invalid selections or keys
  with actionable guidance instead of hanging; one-shot missing-key failures
  point to `dirgha setup` and the zero-key `dirgha demo`.
- Linux release blockers: the eval verifier is accounted for in the shell
  budget with a documented trust boundary, timeout tests treat zombie
  processes as exited, and supervisor startup verifies service identity
  after a short stability window.
- Governed CLI action contexts bind the SHA-256 digest of canonical tool
  arguments instead of an all-zero placeholder.

### Security & Hardening

- Eval sandbox: git-archive materialization accepts only a full hex commit
  id and removes symlinks that escape the destination; artifact verification
  rejects hardlinked and oversized files; acceptance commands run with a
  minimal environment and a process group that is killed on timeout.
  Redaction covers additional token shapes, cookie headers, and bounded PEM
  scans. The gate and statistics share one exact McNemar implementation.

## [2.1.10] - 2026-12-10

Staged candidate (publish pending founder decision). Highlights since 2.1.9:
- `dirgha demo --offline` pilot pack: governed allow/deny/escalate/timeout
  beats with canonical signed receipts, offline verification, tamper-by-name,
  DSSE envelope, and proof-mapped claims (`demo --check`). Default pack goes
  to a fresh OS temp directory; generated private keys are deleted on exit
  unless `--keep-pack` is passed.
- Evidence: truncation-detecting signed checkpoints, field-named tamper
  errors, durable fsynced ledger appends, DSSE export/verification.
- Stack: semantic version ranges, artifact content-digest verification,
  enforced `refuseUnsigned`, real `stack up/status/down` lifecycle, and
  `doctor --strict` refusal cases.
- Control Plane `GET /api/v1/stack/health` with honest unknowns; Arniko as a
  single-profile module adapter with complete scan evidence; support bundle
  command with redacted diagnostics.
- Performance: lazy subcommand loading (barrel-exposed verbs 60–90% faster
  median in local before/after measurements on a loaded host).

### Verified
- 2.1.8 publish attempt failed in CI on a fresh-checkout test dependency
  (`marked`); fixed and published as 2.1.9 (all release jobs green).
- This candidate: Linux full suite and build recorded in the program
  evidence (see `swarm/2026-12-10-gap-closure/` in the project brain).

## [2.1.7] - 2026-12-05

Bounded auto-refresh for the desktop agent inbox panel: configurable
polling (5s/15s/60s/off) over the existing CLI transport, visible-only
and single-flight, exponential backoff on failure, merge-by-id preserving
scroll and drafts, and a persistent last-successful-refresh timestamp so
staleness is always visible. Push/SSE remains a named non-goal.

### Verified
- Clean merge onto the 2.1.6 line (no conflicts); v2.1.6 tag unmoved.
- Desktop suite 588 passed; root mailbox/DAG/A2A suites green; typecheck and lint 0.
- Offline demo receipt digest unchanged by the merge (`84f4b287…`).

## [2.1.6] - 2026-12-05

Desktop agent inbox panel: manage the inter-session mailbox and agent tasks
from the desktop app — inbox listing, task lifecycle states, send and task
transitions over the existing CLI mailbox (argv-array spawn, no shell), with
truthful empty/error states when the CLI is missing or its output is malformed.

### Verified
- Clean merge onto the 2.1.5 line (no conflicts, stop list empty); v2.1.5 tag unmoved.
- Desktop suite 570 passed; root focused suites (mailbox/dag/a2a) green; cargo check exit 0.
- Offline demo receipt digest unchanged by the merge (`84f4b287…`).

## [2.1.5] - 2026-12-05

Integration release staging every verified branch onto the 2.1.4 line:
offline demo proof (`dirgha demo`: gate refusal, signed receipt, tamper
failure), GPU job routing behind the five-check admission gate with per-job
receipts and partial receipts on preemption, Tinker fine-tuning recipes
with receipts (fake provider only — no trainer shipped), teleop provenance
verifier (unsigned video can never verdict `autonomous`), durable
inter-session mailbox with DAG ask steps, Agent Card + task lifecycle,
one cloud image for AWS/Azure/GCP, and the self-contained built-CLI test
harness.

### Verified
- Control-plane suite 416/416 from a fresh archive (409 baseline + 7 deploy-env), 0 failures, 0 skips.
- Full offline suite 1,489 passed; pilot suites green; demo receipt digest unchanged by integration (`84f4b287…`).
- GPU 16, Tinker 12, teleop 16, mailbox/a2a/DAG suites green; typecheck and lint 0.

## [2.1.4] - 2026-12-05

Pilot OS for the control plane, built as a reviewed chain and merged as one
branch. `88a66e4` intake, qualification, proposal/SOW, signing handoff,
onboarding, gated delivery, public status and an admin queue; `a0f259d` intake
idempotency, rate limits with no PII in the 429, idempotent migration, immutable
stage audit and cursor pagination; `ae39c80` owner/admin transitions, viewer
read-only, admin-only JSONL audit export and dry-run-first retention; `2b13d35`
deterministic escaped SOW render in Markdown and HTML, immutable once sent,
revisions as new versions with a document hash; `21e8f3c` delivery runs
(`queued -> running -> review -> closed`, `blocked` explicit) where a start
needs a signed proposal and an approval record and a close needs an evidence
bundle and a review note; `1650054` pilot-only metrics with no record leakage,
pseudonymous lifecycle events, verified backup/restore that refuses a truncated
or older backup, and `docs/pilot-operations.md`.

### Verified
- 57 of 57 pilot tests and typecheck 0 on the merged tree; the module contains
  no send, billing or e-sign call site.
- The full suite additionally has 13 environment failures (ACP, demo and e2e
  need a built `dist/safety` CLI) that reproduce on the untouched base.

## [2.1.3] - 2026-12-04

Patch release after independent verification rejected v2.1.2 documentation facts. dirgha-M2-readme fixes the documentation facts the independent verifier rejected: README test total and stale product-version list, a changelog citation absent from the tag history, and a tool-count claim. The previous tag remains in history.

## [2.1.2] - 2026-12-04

One release for the 2026-12-04 integration: hosted Razorpay subscriptions with
refund-safe entitlements (`9e7c663`), control-plane health and contact intake,
a CLI that refuses an unbuilt checkout instead of exiting zero silently, and
upgraded tar/crypto dependencies.

### Fixed
- CLI no longer exits 0 silently when the checkout is unbuilt.
### Added
- Hosted subscription billing with signed webhooks, deduplication and daily
  provider reconciliation; local grace is cleared when the provider reports an
  already-ended period.
- Control-plane health and contact routes.

All notable changes are tracked here. Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); we use [Semantic Versioning](https://semver.org/).

## [2.0.4] - 2026-12-02

Releases the self-hostable control plane, the Lokahi-gated MCP client and ACP agent hosting, session
import, and the team layer, on top of 2.0.3's host-scoped execution. The npm package name and scope
are unchanged (`@dirgha/code`).

### Added
- **Self-hostable control plane (`packages/control-plane`):** scrypt passwords, cookie sessions with
  CSRF, workspaces, `drg_live_` API tokens, generic OIDC single sign-on, Lokahi policy manifests,
  human approvals, a trace ledger with an independent verifier, and Arniko evidence ingest (SARIF,
  CycloneDX, OpenVEX, CSAF).
- **MCP client with risk-gated tool calls**, a server registry with sealed environments, and an MCP
  server allowlist enforced at import time.
- **ACP agent hosting behind the Lokahi approval gate**, so an external agent's actions are gated and
  receipted like any other tool call.
- **Session import** for on-disk Claude Code, Codex and OpenCode sessions (`dirgha import`).
- **Team layer:** run records, shares, invites, seats (community 5, pilot 10, team 25, enterprise
  unlimited), approval routing and comments, with a published wire contract and an end-to-end demo.
- **Desktop control-plane cockpit:** trace verification, a 45-second approval drawer, and side-by-side
  diffs.

### Security
- **AES-GCM authentication tags are pinned to 16 bytes**, so a truncated tag is rejected.
- **`child_process` uses argv spawning instead of a shell** for non-literal commands.
- **MCP environments are sealed**, approvals are single-use, OIDC state is replay-checked, and file
  access is RBAC-checked.
- Trailing-dot secret paths are refused, npm CVEs are patched, and the OpenCode bridge redacts SSE
  secrets.

### Fixed
- Removed the phantom unpublished `@dirgha/sdk` placeholder and every reference to it.
- `arniko-audit` enumerates a held directory handle portably, without rebinding by pathname.
- Windows private-path ownership accepts the token-owner SID, so an elevated token no longer rejects
  the files it has just hardened.
- `dirgha-hostd` tests opt into the documented non-Windows plaintext key posture, so the Rust suite
  passes on Linux as well as Windows.
- A missed `/api` route answers 404 JSON, never the SPA shell.

## [2.0.3] - 2026-11-28

Public suite release advancing cleanly past the 2026-11-23 `2.0.2` public changelog note. Adds end-to-end host-scoped execution with Noise XX dial-out transport, per-host anchored ledger segments, strict audit writes, and public-tree hygiene.

### Added
- **Host identity, `hostd` action server, and offline receipt verification (`crates/dirgha-core`, `crates/dirgha-hostd`, `src/tools/host-exec.ts`, `docs/host-exec.md`):** Hosts are identified by Ed25519 key fingerprint; `hostd` seals K1 via DPAPI on Windows (refusing plaintext off-Windows without explicit `DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY=1`), records containment tier inside the hashed receipt, and fsyncs receipts before returning observations.
- **Host-scoped approval domains and single-use grants (`crates/lokahi-gate`):** Generalizes `approval_domain` to `host:<host_id>`, introduces `HostPolicy` (`Any` / `Only([...])`) with default refusal (`HOST-SCOPE-NO-RULE`) and single-use `HostGrant` redemption checked before payload parsing.
- **Per-host anchored ledger segments:** Each host signs its own segment head; the orchestrator anchors ordered heads so a withheld, relabelled, or reordered segment fails verification (`ANCHORED_SEGMENT_MISSING`).
- **Host-bound fleet scheduling (`src/fleet/`):** Tasks bound to a host dispatch exclusively through `host_exec` with no local fallback or migration; unreachable hosts go terminal as `lost`.
- **Dial-out Noise XX transport and opaque relay (`crates/dirgha-channel`, `crates/dirgha-relay`, `docs/host-transport.md`):** `hostd` opens no inbound listening socket, pairs on an out-of-band human-readable four-group fingerprint, refuses unpaired hosts before parsing, and routes ciphertext through a keyless slot relay.
- **Strict fail-closed audit sink (`src/audit/writer.ts`, `SAL-212`):** `appendAuditStrict` rejects on directory/write failure for callers requiring strict audit persistence.

### Security & Hygiene
- **Removed private deployment manifests and internal infrastructure configs from the public tree** (folding in PR `#98`): removed `docker-compose.private-stack.yml`, `deploy/k8s/`, `infra/helm/`, `infra/terraform/`, and `results/gateway-latency-benchmark.json`, added them to `.gitignore`, and dropped `deploy/` from the npm package file list.
- **Local CI alignment:** Updated `.forgejo/workflows/linux-ci.yml` and mirrored to `.gitea/workflows/linux-ci.yml` (`runs-on: ubuntu-latest`) for self-hosted Linux verification.

### Known Limits (Tracked Post-2.0.3)
- Relay client authentication (`SAL-222`), K1/K2 key rotation, session recording, and concurrent in-flight actions per host remain tracked for upcoming milestones.
- Cluster `step_forward` remains prototype-only; MuJoCo robotics runs in simulation.

## [2.0.2] - 2026-11-26

Release candidate focused on the local coding agent, approvals, signed audit, scanning, documentation, and installation. Experimental suite tracks are excluded from the supported RC scope.

### Added
- Plugin catalog and host-owned permission gateway in the app server: `plugins/list`, `plugins/add`, `plugins/set-enabled` and `plugins/remove` now answer from `plugin.toml` manifests; enabled state, linked directories and per-action authorization (`PluginCatalog.authorize` over `triggers` and `safety_mapping` tiers) live server-side in a state file plugins cannot write.
- Desktop sidecar (`app_server/`): stdio JSON-RPC 2.0 server speaking the desktop contract (`initialize` handshake, `artifact/list`, `artifact/read`) with a versioned artifact store — one version directory per write, per-attempt history, base64 binary reads and 128 KiB truncation (`app_server/server.py`).
- Progressive artifact streaming: `artifact/read` accepts an offset so the desktop renders large artifacts incrementally.
- Workflow runs over the sidecar (`app_server/workflow.py`): `workflow/start` walks the paper2code stages, writes the deliverable through the versioned store, and emits `workflow.started`, `workflow.updated`, `artifact.created` and `workflow.completed` notifications as full `Event` envelopes (`eventId`, monotonic `sequence`, `type`, thread id) so the desktop's existing subscription reduces them without desktop changes.
- Kernel gate verification inside workflow stages: stages call `dirgha_gate_check` against the built Rust kernel binary (`dirgha-native-host`) and record real Lokahi verdicts (with trace ids) in the checkpoint and the deliverable document; runs still complete offline when the binary is absent.
- Sandboxed artifact preview in the desktop (`desktop/src/features/inspector/ArtifactPreview.tsx`): in-place render with a source toggle, copy and download.
- Standardized TypeScript gateway routing (`dirgha gateway` and `dirgha proxy` explicitly launch the TypeScript implementation).
- Graceful rejection of raw experimental Rust gateway proxy with actionable guidance.
- Clean JSON 413 payload limit enforcement for oversized client requests.
- Test fixture isolation in `crates/native-host` avoiding state collision with user workspace files.
- Hardened vault storage with origin binding and approval checks.
- Durable signed Gateway append intent and external signed high-water checkpoint. An interrupted append can recommit only the exact journaled record and only from its verified base tip; arbitrary or rolled-back ledger prefixes are rejected.
- Windows verified-handle helper for Gateway audit append, truncate, deletion, ACL restriction, and process-start identity. The helper opens without reparse traversal, verifies final paths, returns volume/file identity, and uses absolute paths.
- Gateway audit regressions for malformed and stale intents, unjournaled extensions, signing-key substitution, post-helper pathname replacement, process-id reuse, concurrent appenders, torn-prefix recovery, rollback, and workspace relocation.
- Native cockpit overlapping-client regression covering an authenticated request while another client holds incomplete headers.
- Scanner and DTrack containment regressions for linked paths, inherited ACEs, attacker-writable ancestors, executable identity, descendant cleanup, ACLs, and handle substitution.
- Robotics sidecar regressions for replay escaping, script-safe JSON, CSP nonces, bounded evaluation, finite-state validation, and non-overwriting replay output.

### Security & Hardening
- Supersedes 2.0.1 refusal-event injection: denied, malformed, incomplete, and approval-required tool calls are withheld, and affected streams fail closed instead of forwarding executable refusal payloads.
- Rejects OpenAI and Anthropic parser differentials, conflicting argument aliases, multiple choices, legacy function calls, and unsupported multi-completion requests; duplicate envelope keys and tool arguments are canonicalized before forwarding.
- Bounds buffered SSE data and tool arguments, preserves downstream backpressure, and handles upstream errors and premature closes.
- Revalidates the complete signed Gateway audit chain before every append, rejects legacy or noncanonical ledgers, detects rollback below an external signed checkpoint, and serializes writers across processes.
- Publishes the normal audit tip before the signed high-water tip; committed-intent recovery republishes both before cleanup.
- Writes complete cross-process audit locks to a temporary file, flushes them, and publishes with a hard link so a crash cannot expose a zero-byte live lock.
- Compares lock file device, inode, size, and modification time without relying on Windows change time, which changes during ACL edits.
- Protects Gateway signing keys from tool access and hardens private files with current-user/SYSTEM-only protected Windows ACLs.
- Creates private files with exact protected descriptors, verifies the ACL before and after plaintext writes, publishes through `MoveFileEx` with write-through, and verifies the final target.
- Validates localhost Host headers and browser Origins before injecting provider credentials; every non-loopback Gateway bind requires authentication before request-body consumption.
- Rejects Lokahi modules without an allocator and refuses `requiresApproval` decisions unless auto-approval is enabled or the agent loop supplies a one-shot grant after approval.
- Firefox ribbon-only and partial approvals no longer authorize non-GET actions; complete native signed approval fields are forwarded to Rust, which remains authoritative.
- TUI and agent-loop empty, unrecognized, denied, EOF, and hangup responses fail closed; TTY cleanup restores raw mode and removes listeners; mode-block regressions match execution events by call id.
- Packaged dsh WASM lookup is module-relative and fails closed for missing, corrupt, incomplete, throwing, invalid-memory, and unknown-verdict inputs.
- Rust audit V3 binds the tool name, canonical action digest, safety class, approval nonce, verdict, sequence, previous hash, content hash, public key, and signature; external trust anchors, workspace identity, replay rejection, and rollback detection are enforced.
- DTrack private-key reads are bound to retained file handles, normalized final paths, Windows volume/file identity, handle-relative Unix traversal, and effective-user ownership. Same-user open-handle mutation and post-validation replacement remain known residuals.
- External scanner resolution requires trusted executable identity, trusted directory ancestry, safe Windows ACL semantics, workspace-confined roots, bounded output, and descendant cleanup through Windows Job Objects or Unix process groups.
- Native host scans are workspace-confined and bounded; forged DOM certification is disabled; SAT trusted keys must remain outside the workspace; HTTP framing is strict and authenticated before body consumption.
- Native CSAF/VEX generation requires an existing Ed25519 seed outside the workspace, accepts caller-supplied VEX statements, emits all ten workspace components including `dirgha-cluster`, and makes no default vulnerability claims.
- Native self-test scope is reported as `focused-native-runtime-self-test` with `cluster_crate_exercised: false`.
- OpenRouter provider credentials are removed from process arguments and passed through private curl configuration on stdin; control characters are rejected and diagnostics are redacted.
- Native cockpit uses bounded concurrent connection workers and performs request parsing and response writes outside the shared daemon lock. The native Gateway listener remains sequential.

### Changed
- Windows audit helper compilation now invokes the installed .NET Framework `csc.exe` directly instead of PowerShell `Add-Type`. This removed the observed 30-second compiler timeout, but the focused Windows audit smoke still took 129.9 seconds because audit ACL/private-file setup continues to launch PowerShell.
- The Gateway audit test timeout is 300 seconds so the current Windows implementation can complete; it must be reduced after latency remediation.
- The audit Windows helper validates the caller-supplied canonical ledger path once and reuses that absolute path for helper operations.
- Temporary audit timing instrumentation has been removed from the test suite.

### Fixed
- The policy engine now marks `exec` (not only `delete`) as S2-critical when calling the Lokahi gate, matching `src/gateway/interceptor.ts`.
- Replaced the deprecated `url.parse()` in `src/gateway/server.ts` with the WHATWG `URL` constructor (Node DEP0169).
- Aligned package, gateway health, crypto, bridge, Cargo, desktop, and dsh plugin metadata to 2.0.2.
- Fixed Gateway audit high-water validation to treat the tip and high-water files as siblings, preventing `ENOTDIR` failures on Unix.
- Restored the mandatory allocator in Lokahi verdict test fixtures while preserving fail-closed coverage for modules that omit it.
- Removed dangling source-map references from packaged JavaScript and repaired packaged documentation links.
- Stabilized the cluster worker-ring test by binding its listener before spawning the server, removing a Linux `ECONNREFUSED` startup race.
- Corrected audit-ledger regressions to isolate the missing-file race and verify exact torn-prefix recovery without weakening rollback or tamper checks.
- Removed unsupported fixed-latency claims and corrected experimental cluster/Kubernetes wording and release metadata.
- Fixed process timeouts and atomic file locking on Windows NTFS keystore renames.
- Fixed LSP dynamic module import timeouts by statically resolving built-in tools.
- Corrected Windows security-descriptor length calculation, protected-DACL application, descriptor allocation ownership, and C# `out` identity returns in the audit handle helper.
- Corrected audit helper handling of `ERROR_SUCCESS` descriptors and treats error 122 as a fail-closed race rather than a size-query protocol.
- Binds post-helper bytes to the same `stat` identity object used for comparison, preventing pathname substitution from authorizing another file.
- Re-queries external process-start identities instead of caching them indefinitely, preventing stale lock ownership after PID reuse; only the current process's immutable start identity is cached.
- Prevents a stale append intent from recommissioning a rolled-back prefix after a later signed high-water tip has committed.
- Corrects Windows scanner inheritance flags and separates direct-entry, child-replacement, file, directory, and ancestor mutation masks.
- Caps robotics replay evaluation, escapes HTML, uses script-safe JSON and per-replay CSP nonces, validates finite-state output, and refuses to overwrite existing replay output.

### Scope
- Supported RC scope: local coding agent, approvals, signed audit, scanning, documentation, and installation.
- The RC release gate is Linux-first; Windows TypeScript audit and coverage are not a supported-platform claim.
- Gateway is loopback-default; non-loopback availability is not a release claim.
- Firefox native messaging, cluster, GPU market, robotics, desktop packaging, and enterprise deployment remain experimental or outside the supported RC scope.
- Arniko and Abundance require separate release decisions and evidence.

## [2.0.1] - 2026-11-22

Enterprise Agent Gateway SSE streaming interceptor, Claude Opus-hardened multi-tool isolation, and tamper-evident Ed25519-signed audit ledger.

### Added
- Enterprise SSE streaming reverse proxy interceptor (`src/gateway/streaming.ts`) supporting OpenAI and Anthropic protocol streams.
- Streaming passthrough for benign text content with buffered interception of model tool calls.
- Schema-compliant refusal event injection (`[Lokahi GATE REFUSAL]`) into active client streams on policy violations.
- Tamper-evident append-only cryptographic audit ledger with Ed25519 signatures and SHA-256 hash chaining.
- Persistent ledger chain initialization across gateway restarts (`ensureLedgerInitialized`).

### Security & Hardening
- Claude Opus 5.5 red-team remediation: eliminated parser differential and SSE reassembly bypasses.
- Multi-tool concurrency isolation: block-indexed `Map<number, ActiveAnthropicToolBlock>` preventing race conditions on interleaved Anthropic streaming tool calls.
- Strict fail-closed policy: malformed or unparsable JSON tool argument deltas immediately trigger rejection.
- Shell tokenizer AST hardening against command chaining and flag obfuscation.

## [2.0.0] - 2026-11-20

Dirgha 2.0: one harness for coding agents and robot simulation, now Apache-2.0.

### Added
- Rust kernel `dirgha-native-host` (about 1 MB) serving 24 MCP tools over stdio, browser native messaging and a local HTTP cockpit.
- WebAssembly action gate built from `crates/lokahi-gate`; the TypeScript CLI refuses tool calls when the gate is missing or fails.
- MuJoCo evaluation sidecar with seeded rollouts, failure classification and HTML replay.
- Firefox MV3 extension that runs the gate in the browser.

### Security
- Cockpit API requires a bearer token and sends no cross-origin headers.
- Physical (S2) actions require an Ed25519 signature from a configured approver.
- Ledger keys are random; verification uses a trusted public key.

### Changed
- Licence: Apache-2.0 from 2.0 onwards. 1.x releases keep FSL-1.1-MIT.
- Robotics and hardware tools that do not call real services are labelled `Demo:` and return `"simulated": true`.

### Removed
- The GPU marketplace and Bucky client.

## [1.42.3] — 2026-04-25

### Bug Fixes

* **tui:** input border flicker on mobile — replaced full `borderStyle="single"` box with thin top-only separator, gated behind `isSmallTerminal()`; removed hard-coded `width={cols}` on InputBox (`src/tui/ink/components/InputBox.tsx`)
* **tui:** gap between messages and input bar — `flexGrow={1}` on live transcript area anchors InputBox to bottom (`src/tui/ink/App.tsx`)
* **docs:** agent guidance for long-running shell commands — `nohup` + poll pattern documented at `docs/agents/long-running-commands.md`

## [1.25.0] — 2026-05-11

### Features

* **providers:** DirghaProvider — sign in once with `dirgha login` and use configured OpenRouter models without managing an API key ([source](https://github.com/Dirgha-AI/dirgha/blob/main/src/providers/dirgha.ts))
* **cli:** cold-start wizard blocks on unconfigured installs and guides user through login or BYOK setup (`first-run.ts`, `wizard.ts`, `setup.ts`)

### Bug Fixes

* **tui:** mobile jitter — `isSmallTerminal()` now re-evaluates on SIGWINCH instead of caching at startup; flush floor auto-adapts to 200ms, spinner to 200ms, statusbar tick to 3s on terminals <80 cols or <30 rows
* **tui:** SIGWINCH debounced in `index.ts` — phone rotation no longer triggers immediate full Ink repaint, debounced by `minFlushMs()`
* **tui:** `use-elapsed` interval now uses `statusbarTickMs()` instead of hardcoded 1000ms; restarts on resize
* **tui:** tool lifecycle events (`toolcall_start/end`, `tool_exec_start/end`) batched through microtask queue — 4 repaints per tool call reduced to 1
* **tui:** adaptive backpressure — `flushDelay()` raises floor automatically when actual frame render time exceeds `minFlushMs() × 1.5` (EMA smoothed, 500ms cap)
* **providers:** `deepseek/` prefix routes to native DeepSeek direct API (not NVIDIA NIM) — flash model no longer hangs
* **providers:** `ring-2.6-1t:free` replaces retired `ling-2.6-1t:free` across fallback chain, E2E tests, and CI judge fleet

## [1.23.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.22.0...v1.23.0) (2026-05-08)


### Features

* 10/10 polish — collapsible thinking, theme consistency, syntax highlighting, stream spinner ([e47e687](https://github.com/Dirgha-AI/dirgha-code/commit/e47e687108959823462e8999796a4178c11c8eee))
* dirgha-self-test — 9-test regression suite against live API ([eed2b95](https://github.com/Dirgha-AI/dirgha-code/commit/eed2b95845aa4aaca01260ccdb087cd59aa86ec5))
* dirgha-self-test — comprehensive live API regression suite ([9087b64](https://github.com/Dirgha-AI/dirgha-code/commit/9087b645713aa31e17d3772c911b2945abf85624))
* **embeddings:** local Xenova + remote HTTP adapters ([#68](https://github.com/Dirgha-AI/dirgha-code/issues/68)) ([9f557c1](https://github.com/Dirgha-AI/dirgha-code/commit/9f557c10459cfe43a8f00c61ebc44e22fd009ddd))
* fleet --template &lt;name&gt; wires TEAM_TEMPLATES into runFleet() — skip LLM ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))
* Gemini CLI-style thinking — always visible bubble, summary+body ([8e0c6bc](https://github.com/Dirgha-AI/dirgha-code/commit/8e0c6bc85e744107298ea86a6a9907eb9e369910))
* github tool + shell PTY streaming ([3f3adf2](https://github.com/Dirgha-AI/dirgha-code/commit/3f3adf27a10a7ba69cea5401c276b9b9fb1b688e))
* push CLI audit entries to gateway at turn-end ([13e83d4](https://github.com/Dirgha-AI/dirgha-code/commit/13e83d409665188b7db768090a601d0661599208))
* **safety:** explicit /sandbox mode + Ink picker + 20 regression tests ([6aac42c](https://github.com/Dirgha-AI/dirgha-code/commit/6aac42c1ebda69ed4878a93520dc44a8951cd275))
* **state:** graph_nodes + graph_edges + graph_neighbors + graph_traverse tools ([#66](https://github.com/Dirgha-AI/dirgha-code/issues/66)) ([59bebba](https://github.com/Dirgha-AI/dirgha-code/commit/59bebba7eb938f4f0fd4a34ec8fa37c16f534762))
* **state:** markdown memory/KB → SQLite-backed index + db_workspace_info tool ([#69](https://github.com/Dirgha-AI/dirgha-code/issues/69)) ([b35a296](https://github.com/Dirgha-AI/dirgha-code/commit/b35a296be51227dc866711676166a9b16b666e5b))
* **state:** single-transaction API across relational + FTS + vector + graph ([#67](https://github.com/Dirgha-AI/dirgha-code/issues/67)) ([f098705](https://github.com/Dirgha-AI/dirgha-code/commit/f0987054595179c417ef7390aac9aa9b804d1dea))
* **state:** sqlite-vec extension + embeddings virtual table + kb_search tool ([#65](https://github.com/Dirgha-AI/dirgha-code/issues/65)) ([4939c35](https://github.com/Dirgha-AI/dirgha-code/commit/4939c351c1639ac4dc018db68953d0b95b7b493c))
* **tui:** LLM-emitted session title on first response ([bd4906d](https://github.com/Dirgha-AI/dirgha-code/commit/bd4906d6fdbc133442a553d66b280d354beba7f3))
* v1.20.26 — security hardening + fleet templates + config locking ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))


### Bug Fixes

* add git to WRITE_TOOLS, default-block browser without explicit action ([36c482c](https://github.com/Dirgha-AI/dirgha-code/commit/36c482ce79b0d32bb122a667defc69853afa3d61))
* advisory lockfile around config read+merge+write (10-retry, stale steal). ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))
* **audit:** tail exits cleanly in non-TTY context ([5f084ff](https://github.com/Dirgha-AI/dirgha-code/commit/5f084ff32508000d16510d161fd0e54beb32c6fd))
* **ci:** remove vite override to eliminate rolldown native binding failure ([8b7713f](https://github.com/Dirgha-AI/dirgha-code/commit/8b7713f8abe0bd8cb9208a9bccbd243fda1bf425))
* **cli:** YOLO mode interactive env propagation + jitter stability test harness ([6a5aec0](https://github.com/Dirgha-AI/dirgha-code/commit/6a5aec038e17a5cc9c913a6045a967788f939789))
* **doctor:** cwd-independent playwright probe + singleton memory probe ([21bc276](https://github.com/Dirgha-AI/dirgha-code/commit/21bc276c753b7bdd6d236a7301a681c258461072))
* **doctor:** legacy doctor-probe-&lt;ts&gt; sweep + --strict exit gate ([9bc6cf9](https://github.com/Dirgha-AI/dirgha-code/commit/9bc6cf9a88bf6529bac294c5117aea13eea97977))
* **failover:** demote MiniMax-M2.7 + Llama-4-Maverick from auto-pick ([5c0dc1e](https://github.com/Dirgha-AI/dirgha-code/commit/5c0dc1e9bbdeb3629a46207e9178805998cb9747))
* **kernel:** race tool.execute against ctx.signal — ESC aborts within ~50ms ([48e512a](https://github.com/Dirgha-AI/dirgha-code/commit/48e512ab94cf46136d10fc91a0ea9568ba73cb4e))
* **memory:** slugify single-arg `memory add` + fix terminology ([6b5a1d2](https://github.com/Dirgha-AI/dirgha-code/commit/6b5a1d296056a55410cf6a21d2496d4b38394691))
* **providers:** tighten total request timeout from 5min to 90s ([704d97c](https://github.com/Dirgha-AI/dirgha-code/commit/704d97c1094aceacfb215ff084e24654050c88ac))
* publish uses NODE_AUTH_TOKEN instead of OIDC trusted publisher ([b69eddc](https://github.com/Dirgha-AI/dirgha-code/commit/b69eddc6db09bfee5fa05b8a82213d768b2d008f))
* remove unused vars — unblock CI lint gate ([4e6d35f](https://github.com/Dirgha-AI/dirgha-code/commit/4e6d35f2d7590f6cdfd6c76dfff10b901844b059))
* resolve all 8 CLI offline test failures ([4de18cb](https://github.com/Dirgha-AI/dirgha-code/commit/4de18cbfbeeb437b397ad9cd3ee3101c2e46e777))
* skip vendor builds gracefully when SHA is PENDING ([5fd2d51](https://github.com/Dirgha-AI/dirgha-code/commit/5fd2d51c0ead562c301597b0b839ed646395a17d))
* **smoke:** repair nightly Provider Smoke matrix ([a59469f](https://github.com/Dirgha-AI/dirgha-code/commit/a59469f42ca81948cc95803f0d6d1352a187e141))
* **state:** migrate legacy messages/sessions schema on open ([3b307b7](https://github.com/Dirgha-AI/dirgha-code/commit/3b307b79492cab4c39a681d08078de9b9452a1ca))
* **state:** use createRequire for better-sqlite3 in ESM context ([01b3652](https://github.com/Dirgha-AI/dirgha-code/commit/01b3652d7f0106e27d629d3889323dd4a2035c06))
* suppress flicker detector false-positives during TUI startup (first 5 frames) ([634dfd1](https://github.com/Dirgha-AI/dirgha-code/commit/634dfd1f64e6f347a7e4ae55a4e55d6d6ee9469e))
* sync package.json to v1.20.25 ([49d209c](https://github.com/Dirgha-AI/dirgha-code/commit/49d209c41da659fd5a4a361041b557a00cd74605))
* ThinkingBlock palette.colors.border type error ([53ba9b6](https://github.com/Dirgha-AI/dirgha-code/commit/53ba9b6f405a900e820312e573333e8e90d5d2a3))
* **tui+kernel:** logo re-emit flicker + TTFT retry storm ([4dc8448](https://github.com/Dirgha-AI/dirgha-code/commit/4dc8448eb9343baf3e996a0ade05f44e0ec5075a))
* **tui:** default alt buffer off + emit OSC terminal title ([1f7dbb4](https://github.com/Dirgha-AI/dirgha-code/commit/1f7dbb41ac8eb4fbfad5b0a8ec5f8ab2f0a68336))
* **tui:** eliminate logo flicker and layout instability ([82d8d8f](https://github.com/Dirgha-AI/dirgha-code/commit/82d8d8f1c8142149117892573dde7ce2629048a0))
* **tui:** reliable ESC/Ctrl-C abort + reduced tool-progress flicker ([9fb8998](https://github.com/Dirgha-AI/dirgha-code/commit/9fb89982a72fca10852fcf3e362ce1ac53823368))
* **tui:** stop 1Hz body pulse from idle ToolBox elapsed subscriptions ([c734d97](https://github.com/Dirgha-AI/dirgha-code/commit/c734d976b0cf5953518b19d74148ef19d6fe04de))
* **tui:** upgrade ink 5→7 + react 18→19 for synchronized output (DECSET 2026) ([cf9eb4f](https://github.com/Dirgha-AI/dirgha-code/commit/cf9eb4f3beb50ac7517c6aa4b10114b3c6b6739c))
* **tui:** warming-up hint after 5s on slow free-tier first-token ([3670adb](https://github.com/Dirgha-AI/dirgha-code/commit/3670adba78a811f0f0270a88b8cc0e64a4f14db1))
* unused variable + undefined reference in compaction.ts ([e45d6f1](https://github.com/Dirgha-AI/dirgha-code/commit/e45d6f140f3a8f4827d49af72c88cdce750ec5c2))
* update bug-regression expectations for mode enforcement ([c032a0e](https://github.com/Dirgha-AI/dirgha-code/commit/c032a0ebe405494925cd6b97028c60aad061f956))
* UX scorer non-blocking — recording infra broken in CI (0 chars captured) ([aee9678](https://github.com/Dirgha-AI/dirgha-code/commit/aee96780f76fc616ac4cb33aed8601cf968f4d69))

## [1.22.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.21.0...v1.22.0) (2026-05-08)


### Features

* 10/10 polish — collapsible thinking, theme consistency, syntax highlighting, stream spinner ([e47e687](https://github.com/Dirgha-AI/dirgha-code/commit/e47e687108959823462e8999796a4178c11c8eee))
* dirgha-self-test — 9-test regression suite against live API ([eed2b95](https://github.com/Dirgha-AI/dirgha-code/commit/eed2b95845aa4aaca01260ccdb087cd59aa86ec5))
* dirgha-self-test — comprehensive live API regression suite ([9087b64](https://github.com/Dirgha-AI/dirgha-code/commit/9087b645713aa31e17d3772c911b2945abf85624))
* fleet --template &lt;name&gt; wires TEAM_TEMPLATES into runFleet() — skip LLM ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))
* Gemini CLI-style thinking — always visible bubble, summary+body ([8e0c6bc](https://github.com/Dirgha-AI/dirgha-code/commit/8e0c6bc85e744107298ea86a6a9907eb9e369910))
* github tool + shell PTY streaming ([3f3adf2](https://github.com/Dirgha-AI/dirgha-code/commit/3f3adf27a10a7ba69cea5401c276b9b9fb1b688e))
* push CLI audit entries to gateway at turn-end ([13e83d4](https://github.com/Dirgha-AI/dirgha-code/commit/13e83d409665188b7db768090a601d0661599208))
* Sprint 4-5 — virtualized transcript, flicker detector, render metrics, InputBox cleanup, Date.now fix, compaction thinking, DB telemetry ([b66803d](https://github.com/Dirgha-AI/dirgha-code/commit/b66803db2400506f8b8ffe28b4a64b903506d224))
* **tui:** LLM-emitted session title on first response ([bd4906d](https://github.com/Dirgha-AI/dirgha-code/commit/bd4906d6fdbc133442a553d66b280d354beba7f3))
* v1.20.26 — security hardening + fleet templates + config locking ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))


### Bug Fixes

* add git to WRITE_TOOLS, default-block browser without explicit action ([36c482c](https://github.com/Dirgha-AI/dirgha-code/commit/36c482ce79b0d32bb122a667defc69853afa3d61))
* advisory lockfile around config read+merge+write (10-retry, stale steal). ([6f88fd3](https://github.com/Dirgha-AI/dirgha-code/commit/6f88fd3f3609522d377ba15e261311d16e9bba82))
* **audit:** tail exits cleanly in non-TTY context ([5f084ff](https://github.com/Dirgha-AI/dirgha-code/commit/5f084ff32508000d16510d161fd0e54beb32c6fd))
* **ci:** remove vite override to eliminate rolldown native binding failure ([8b7713f](https://github.com/Dirgha-AI/dirgha-code/commit/8b7713f8abe0bd8cb9208a9bccbd243fda1bf425))
* **cli:** YOLO mode interactive env propagation + jitter stability test harness ([6a5aec0](https://github.com/Dirgha-AI/dirgha-code/commit/6a5aec038e17a5cc9c913a6045a967788f939789))
* **doctor:** cwd-independent playwright probe + singleton memory probe ([21bc276](https://github.com/Dirgha-AI/dirgha-code/commit/21bc276c753b7bdd6d236a7301a681c258461072))
* **doctor:** legacy doctor-probe-&lt;ts&gt; sweep + --strict exit gate ([9bc6cf9](https://github.com/Dirgha-AI/dirgha-code/commit/9bc6cf9a88bf6529bac294c5117aea13eea97977))
* **failover:** demote MiniMax-M2.7 + Llama-4-Maverick from auto-pick ([5c0dc1e](https://github.com/Dirgha-AI/dirgha-code/commit/5c0dc1e9bbdeb3629a46207e9178805998cb9747))
* **memory:** slugify single-arg `memory add` + fix terminology ([6b5a1d2](https://github.com/Dirgha-AI/dirgha-code/commit/6b5a1d296056a55410cf6a21d2496d4b38394691))
* **providers:** tighten total request timeout from 5min to 90s ([704d97c](https://github.com/Dirgha-AI/dirgha-code/commit/704d97c1094aceacfb215ff084e24654050c88ac))
* publish uses NODE_AUTH_TOKEN instead of OIDC trusted publisher ([b69eddc](https://github.com/Dirgha-AI/dirgha-code/commit/b69eddc6db09bfee5fa05b8a82213d768b2d008f))
* remove unused vars — unblock CI lint gate ([4e6d35f](https://github.com/Dirgha-AI/dirgha-code/commit/4e6d35f2d7590f6cdfd6c76dfff10b901844b059))
* resolve all 8 CLI offline test failures ([4de18cb](https://github.com/Dirgha-AI/dirgha-code/commit/4de18cbfbeeb437b397ad9cd3ee3101c2e46e777))
* skip vendor builds gracefully when SHA is PENDING ([5fd2d51](https://github.com/Dirgha-AI/dirgha-code/commit/5fd2d51c0ead562c301597b0b839ed646395a17d))
* smart exponential-backoff health monitor instead of aggressive blacklist ([79647c3](https://github.com/Dirgha-AI/dirgha-code/commit/79647c32648f059528064d810a61d079d333921f))
* **smoke:** repair nightly Provider Smoke matrix ([a59469f](https://github.com/Dirgha-AI/dirgha-code/commit/a59469f42ca81948cc95803f0d6d1352a187e141))
* **state:** migrate legacy messages/sessions schema on open ([3b307b7](https://github.com/Dirgha-AI/dirgha-code/commit/3b307b79492cab4c39a681d08078de9b9452a1ca))
* **state:** use createRequire for better-sqlite3 in ESM context ([01b3652](https://github.com/Dirgha-AI/dirgha-code/commit/01b3652d7f0106e27d629d3889323dd4a2035c06))
* suppress flicker detector false-positives during TUI startup (first 5 frames) ([634dfd1](https://github.com/Dirgha-AI/dirgha-code/commit/634dfd1f64e6f347a7e4ae55a4e55d6d6ee9469e))
* sync package.json to v1.20.25 ([49d209c](https://github.com/Dirgha-AI/dirgha-code/commit/49d209c41da659fd5a4a361041b557a00cd74605))
* ThinkingBlock palette.colors.border type error ([53ba9b6](https://github.com/Dirgha-AI/dirgha-code/commit/53ba9b6f405a900e820312e573333e8e90d5d2a3))
* **tui+kernel:** logo re-emit flicker + TTFT retry storm ([4dc8448](https://github.com/Dirgha-AI/dirgha-code/commit/4dc8448eb9343baf3e996a0ade05f44e0ec5075a))
* **tui:** default alt buffer off + emit OSC terminal title ([1f7dbb4](https://github.com/Dirgha-AI/dirgha-code/commit/1f7dbb41ac8eb4fbfad5b0a8ec5f8ab2f0a68336))
* **tui:** eliminate logo flicker and layout instability ([82d8d8f](https://github.com/Dirgha-AI/dirgha-code/commit/82d8d8f1c8142149117892573dde7ce2629048a0))
* **tui:** reliable ESC/Ctrl-C abort + reduced tool-progress flicker ([9fb8998](https://github.com/Dirgha-AI/dirgha-code/commit/9fb89982a72fca10852fcf3e362ce1ac53823368))
* **tui:** stop 1Hz body pulse from idle ToolBox elapsed subscriptions ([c734d97](https://github.com/Dirgha-AI/dirgha-code/commit/c734d976b0cf5953518b19d74148ef19d6fe04de))
* **tui:** upgrade ink 5→7 + react 18→19 for synchronized output (DECSET 2026) ([cf9eb4f](https://github.com/Dirgha-AI/dirgha-code/commit/cf9eb4f3beb50ac7517c6aa4b10114b3c6b6739c))
* **tui:** warming-up hint after 5s on slow free-tier first-token ([3670adb](https://github.com/Dirgha-AI/dirgha-code/commit/3670adba78a811f0f0270a88b8cc0e64a4f14db1))
* unused variable + undefined reference in compaction.ts ([e45d6f1](https://github.com/Dirgha-AI/dirgha-code/commit/e45d6f140f3a8f4827d49af72c88cdce750ec5c2))
* update bug-regression expectations for mode enforcement ([c032a0e](https://github.com/Dirgha-AI/dirgha-code/commit/c032a0ebe405494925cd6b97028c60aad061f956))
* UX scorer non-blocking — recording infra broken in CI (0 chars captured) ([aee9678](https://github.com/Dirgha-AI/dirgha-code/commit/aee96780f76fc616ac4cb33aed8601cf968f4d69))

## [1.21.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.39...v1.21.0) (2026-05-08)


### Features

* **tui:** LLM-emitted session title on first response ([bd4906d](https://github.com/Dirgha-AI/dirgha-code/commit/bd4906d6fdbc133442a553d66b280d354beba7f3))

## [1.20.39](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.38...v1.20.39) (2026-05-08)


### Bug Fixes

* **tui:** default alt buffer off + emit OSC terminal title ([1f7dbb4](https://github.com/Dirgha-AI/dirgha-code/commit/1f7dbb41ac8eb4fbfad5b0a8ec5f8ab2f0a68336))

## [1.20.38](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.37...v1.20.38) (2026-05-08)


### Bug Fixes

* **tui:** upgrade ink 5→7 + react 18→19 for synchronized output (DECSET 2026) ([cf9eb4f](https://github.com/Dirgha-AI/dirgha-code/commit/cf9eb4f3beb50ac7517c6aa4b10114b3c6b6739c))

## [1.20.37](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.36...v1.20.37) (2026-05-08)


### Bug Fixes

* **tui:** stop 1Hz body pulse from idle ToolBox elapsed subscriptions ([c734d97](https://github.com/Dirgha-AI/dirgha-code/commit/c734d976b0cf5953518b19d74148ef19d6fe04de))

## [1.20.36](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.35...v1.20.36) (2026-05-08)


### Bug Fixes

* **tui+kernel:** logo re-emit flicker + TTFT retry storm ([4dc8448](https://github.com/Dirgha-AI/dirgha-code/commit/4dc8448eb9343baf3e996a0ade05f44e0ec5075a))

## [1.20.35](https://github.com/Dirgha-AI/dirgha-code/compare/v1.20.34...v1.20.35) (2026-05-08)


### Bug Fixes

* **cli:** YOLO mode interactive env propagation + jitter stability test harness ([6a5aec0](https://github.com/Dirgha-AI/dirgha-code/commit/6a5aec038e17a5cc9c913a6045a967788f939789))
* **smoke:** repair nightly Provider Smoke matrix ([a59469f](https://github.com/Dirgha-AI/dirgha-code/commit/a59469f42ca81948cc95803f0d6d1352a187e141))

## [1.20.34] — 2026-05-08

### Fixed

- **5-min total-request timeout was too lenient.** `nvidia.ts`, `openrouter.ts`, and `deepseek.ts` defaulted `timeoutMs` to 300_000. Combined with the 30 s mid-stream stall detector that's effectively the worst-case wait a user can hit on a stuck upstream — verified live: `meta/llama-4-maverick-17b-128e-instruct` on NIM hangs 300 s on tool-call requests before erroring out. Lowered to 90_000 across all three adapters: enough headroom for any single-turn LLM response, but the user now waits ≤90 s on a wedged provider instead of 5 min.
- **`buildFailoverChain` could auto-pick known-broken free models.** Two free NIM models reliably hung in the 2026-05-08 audit: `minimaxai/minimax-m2.7` (60 s timeout, 0 bytes) and `meta/llama-4-maverick-17b-128e-instruct` (300 s on tool calls). `src/intelligence/failover-chain.ts` now soft-blacklists both from the free-fallback tier so a primary failure doesn't auto-route onto a wedged model. They remain in `dirgha models list` for manual `--model` selection.
- **`dirgha doctor` cleans up legacy `doctor-probe-<ts>` pollution on first run.** v1.20.33 stopped *creating* timestamped probe entries (singleton id now), but machines upgraded from earlier versions still carried the old pile. `checkMemoryStore` now sweeps any id matching `^doctor-probe-\d+` before writing the singleton, so a single doctor invocation cleans up the backlog.
- **`dirgha doctor` exit code now gates on local checks only by default.** Pre-fix, an invalid Anthropic key (or any remote-auth failure) caused exit 1, breaking the use of `dirgha doctor` as a CI smoke probe. Now: default exit considers only local checks (`node`, `git`, `dirgha-home`, `terminal`, `lsp`, `cron`, `disk-space`, `session-store`, `memory-store`, `db-errors`); pass `--strict` to restore the union behaviour.
- **TUI spinner now shows "warming up" hint on slow first-token.** The `GeneratingIndicator` rendered a static `generating…` for the entire duration of the agent turn. On free-tier NIM models with 10-30 s time-to-first-token (Kimi K2.6 routinely) new users assumed the CLI was stuck. The indicator now shows elapsed seconds and, after 5 s of zero output tokens, switches to `warming up · 12s · first token can take 10-30s on free models`. Flips back to `generating · Xs` once tokens flow.

## [1.20.33] — 2026-05-08

### Fixed

- **SQLite was disabled by an ESM/CJS bug.** `src/state/db.ts` called bare `require("better-sqlite3")` from inside an ES Module. At runtime this threw `ReferenceError: require is not defined`, which the `catch` rewrote as `SQLite unavailable (optional feature) — run "dirgha setup --features" to install.`. Every CLI invocation failed to open `~/.dirgha/dirgha.db`, even though the native module is bundled with `@dirgha/code` and the database file already existed and was healthy. On affected machines, message persistence had been silently failing for an unknown number of releases. Replaced with `createRequire(import.meta.url)`. Same fix applied to dormant `require()` calls in `src/cli/slash/paste.ts` and `src/cli/subcommands/feature-setup.ts`.
- **Spurious "DB writes failing" warning.** `src/state/db-telemetry.ts` armed the stderr warning at `failedWrites >= 10` and persisted that counter across processes, so once an environment crossed the threshold every future run printed the warning forever. The warning also lacked the actual cause. Now the warning includes `telemetry.lastError` (so users see what to fix), and `failedWrites` resets to 0 on the first successful write of the process.
- **`dirgha audit tail` hung in non-TTY contexts.** The subcommand always installed `fs.watch` and waited for SIGINT, so any pipe / script / CI invocation blocked indefinitely. Added `--no-follow` and `-n N` (`--last N`) flags; default to no-follow when `process.stdout.isTTY` is `false`, matching the `journalctl` / `kubectl logs` pattern. The `(following — Ctrl-C to stop)` hint is now suppressed in non-follow mode.
- **`dirgha doctor` playwright check was cwd-dependent.** Spawned `node -e "require('playwright')"` whose subprocess inherited `process.cwd()`, so the resolution matched `<cwd>/node_modules/playwright` and gave false negatives anywhere outside the CLI's own checkout. Replaced with an in-process `createRequire(import.meta.url).resolve("playwright")` probe rooted at the CLI's install location.
- **`dirgha doctor` polluted user memory.** `checkSessionStore` and `checkMemoryStore` wrote a probe entry with id `doctor-probe-${Date.now()}` on every invocation, accumulating in `~/.dirgha/memory/` (one machine had 18 of them, drowning user-authored entries in `dirgha memory list`). Switched to a fixed singleton id `doctor-probe` plus best-effort cleanup; each doctor run now leaves at most one probe entry behind.
- **`dirgha memory add "<long human string>"` was hard-rejected.** A single positional containing spaces, colons, or other non-id characters failed with `Invalid memory key …` (also the wrong noun: the help and rest of the codebase say `id`). Now: when only one positional is supplied and it isn't a valid id, the CLI auto-slugifies it (lowercase, runs of non-id chars → dash, trim, cap at 60 chars, fallback `memory-<unix-ms>`), uses the slug as id and the original string as description, and prints `(slugified from "...")` so the user sees what happened. The two-arg form is unchanged. Validation error message now says "id" not "key".

## [1.20.10] — 2026-05-03

### Fixed

- YOLO mode tool blocking: `enforceMode()` was only exempting `act` mode from write-tool blocking; YOLO mode incorrectly blocked `shell`, `fs_write`, `git`, etc. with "[MODE BLOCK]" errors. Added `yolo` to the exemption.
- Logo jitter in TUI: `<Static items={[{ key: "logo" }]}>` created new array/object references on every render, causing Ink's Static component to re-evaluate the Logo output each frame. Memoized with `useMemo`.

## [1.20.9] — 2026-05-03

### Fixed

- DeepSeek multi-turn 400: `reasoning_content` echo-back. The reasoning channel capture was gated behind `includeThinking` which was `false` for `deepseek-v4-flash` (excluded from `THINKING_MODELS`). The API returns `reasoning_content` regardless — dropping it caused HTTP 400 on every subsequent turn. Removed the gate; reasoning content is now always captured and echoed back for multi-turn compliance.

## [1.20.3] — 2026-05-02

### Fixed

- TUI streaming: reverted Static-around-transcript regression introduced in 1.20.2; committed turns now render in a dynamic Box, preventing duplicate frozen snapshots that pushed the live stream off screen.
- TUI: fixed React key warning on Logo inside Static (`key="logo"` on returned element).

## [1.20.2] — 2026-05-02

### Fixed

- TUI streaming swallow: `commitLive()` now cancels pending flush timers before committing, preventing last-chunk token loss on fast providers.
- TUI Static key: `committedItems` now carries the transcript snapshot; Static render receives `item.transcript` directly, eliminating stale-closure freeze and React key warning.
- `dirgha ask --mode plan/verify/ask`: mode enforcement now correctly blocks write tools (shell, fs_write, fs_edit, git) — previously the `--mode` flag was silently ignored.

## [1.20.1] — 2026-05-02

### Fixed

- CI: Windows runner now uses `npm install` to resolve platform-specific rolldown native binding (`@rolldown/binding-win32-x64-msvc`) omitted from Linux-generated lockfile.
- CI: Browser tool offline test now skips gracefully when Playwright Chromium executable is not installed (instead of failing the suite).
- Publish: prepublish-guard no longer flags cosign SBOM certificate `.pem` files as secrets; only PEM files containing `PRIVATE KEY` are blocked.

## [1.20.0] — 2026-05-02

### Added

- BYOK multi-key pool: rotate across multiple provider keys, health-aware eviction.
- `dirgha update` command: self-update CLI to latest npm release.
- `dirgha cost` command: show token spend per session and cumulative totals.
- `dirgha undo` command: revert last agent-applied file change.
- Ask mode: `--ask` flag gates all tool executions behind a confirmation prompt.
- 34 new model aliases across NVIDIA, OpenRouter, and local Ollama.
- 41 new unit + integration tests (vitest).
- MCP OAuth bearer rotation: auto-refresh expired MCP server tokens.
- StatusBar tok/s display: real-time tokens-per-second in the TUI footer.
- `git_state` injection: current branch + dirty status appended to system prompt.
- Compaction telemetry: log context compaction events to crash-log.
- Ledger ranked search: cost ledger now supports ranked/fuzzy queries.
- TS extensions API: `dirgha.extensions.register()` for first-party plugin hooks.
- `audit-codebase` one-liner skill shortcut.
- Prepublish guard: blocks `npm publish` if dist/ is stale or tests are failing.

### Fixed

- NIM delta.reasoning streaming: correctly buffers partial reasoning_content chunks.
- Mid-session failover: provider failover no longer drops the current tool result.
- BYOK env hydration: env-var keys are now loaded before first request, not lazily.
- Login flag passthrough: `--login` correctly forwarded through the CLI entry point.
- Task tool wiring: TaskCreate/TaskUpdate/TaskGet now resolve in agent tool loop.
- ErrorClassifier wiring: classifier applied to all provider errors, not just OpenAI.
- Skills install URL flag-injection rejection: `dirgha skills install` validates URLs.

## [1.18.0] — Kernel hardening, supply-chain hardening, security audit

### Stability

- EPIPE/EIO crash guards: process stdout/stderr/stdin error handlers prevent crash-log spam on PTY close.
- Stall detection: HTTP streaming aborts after 30s of no bytes received (prevents 5-min hangs).
- Crash log rotation: auto-rotates at 10 MB, keeps last 200 entries.
- Per-tool timeout enforcement: every tool gets a configurable `timeoutMs`; shell defaults to 5 min.
- Event queue backpressure: queue overflow emits a synthetic `backpressure` error event instead of silent drops; `drain()` API added.

### Daemon

- Graceful shutdown: state-machine (`running → shuttingDown → exited`), AbortController signals all in-flight agents, 10s deadline, session flush.

### Providers

- Failover cascade: `buildFailoverChain()` — 4-tier chain (user → same-family → registry → free), health-aware.
- DeepSeek-native prefix stripping (`deepseek-native/`).
- OpenRouter thinking pattern fix for `tencent/hy3` models.
- OpenAI-compat: synthetic tool call IDs, try/finally around SSE loop, dead `thinkBuffer` removed.
- Health scoring: 60s TTL compaction prunes stale windows; NaN/latency/cost fixes.

### Security

- Shell injection fix in hooks config-bridge (argv splitting, shell: false).
- Path traversal bypass fixed in safety policy (relative path resolution).
- Seatbelt profile injection blocked (reject unsafe chars).
- PowerShell command injection fixed in /paste.

### Kernel

- Event-stream handler recursion guard (max depth 1).
- contextTransform errors isolated from provider errors.
- `toolResultMessage` accepts configurable role.
- `assembleTurn` handles duplicate tool IDs, unmatched toolcall_end, missing toolcall_start.
- `maxTurns` clamping (0–1000), validated at config load.
- `StopReason` union expanded with `max_turns`.

### Tools

- Git cwd separator fix (`startsWith` → `startsWith(cwd + sep)`).
- Shell `exit` → `close` event for pipe closure handling.
- Cron atomic writes (temp file + rename), `dirname()` instead of `lastIndexOf('/')`.
- Browser connection check (`isConnected?.() !== false`).
- Multimodal path containment check.
- Tripleshot `handleFor` null-safe return.

### CLI/TUI

- Config schema versioning (`schemaVersion: 1`) with `migrateConfigSchema()`.
- Silent config loss now warns to stderr.
- Null config spread guard (`value !== null` check).
- ThinkingBlock: `useInput({ isActive: false })` fixes Enter-after-paste; text color changed to white.
- commitLive race condition fixed (liveItemsRef synchronous mirror).
- Slash dispatch errors caught and surfaced instead of freezing REPL.
- Fleet stdout monkey-patch scoped and restored.
- Input approval stdin error handling.

### Fleet

- DAG workflows: `runDag()` chains agents sequentially with cumulative context propagation.
- `withLock` timeout recovery with atomic write fallback.
- `ledger-hook` empty array guard.

### Security (second pass — depth audit)

- Path traversal in `/memory` — `assertValidKey()` now enforced in `get`, `upsert`, `remove` (previously only in the adapter's `save`).
- Path traversal in `/session rename` — `sessionPath()` validates id via `basename()` before building the file path.
- Path traversal in `scaffold --name` — `deriveName()` rejects names containing path separators.
- API key leak in TUI — `inputFocus` is now `false` when `KeySetOverlay` or `ApprovalPrompt` is active; keystrokes no longer bleed into the chat input box.
- `meta/llama-3.3-70b-instruct` was misattributed to `provider: "nvidia"` in `prices.ts` while dispatch routes it via OpenRouter — cost tracking now matches actual routing.

### Reliability (second pass)

- `cost.ts` NaN guard — malformed token counts from providers no longer poison session totals; `safeInt()` sanitizes before accumulation.
- `lsp/client.ts` timer leak — `setTimeout` handle now `clearTimeout`-ed when response resolves first; accumulation across long sessions prevented.
- `models-dev-sync.ts` — `getCatalogue()` falls back to stale cache on network failure instead of throwing.
- `web/server.ts` URL routing — route matching now uses `URL.pathname` so query-string requests (e.g. `?foo=bar`) are handled correctly.

### TUI

- `ThinkingBlock` — `isActive: false` on `useInput` was silently dead; expand/collapse via Enter now works.

### CI / Supply-chain

- `npm audit --audit-level=high --omit=dev` is now a CI gate (blocks PRs with high+ CVEs).
- SBOM emitted on every release in CycloneDX + SPDX formats; cosign-signed and attached to GitHub Releases.
- Bundle-size budget updated to 6 MB (vendor/rtk binary included since v1.17).
- Dependabot weekly PRs (grouped: eslint, ink, types, vitest stack).
- OpenSSF Scorecard runs weekly + on push to main; result published to scorecard.dev.
- TypeScript upgraded to `^5.9.3` (required by `@tobilu/qmd` peer dep); Buffer type strictness fixes across 7 files.
- `react` pinned to `^18.3.1` to satisfy `react-reconciler@0.29.2` peer dep.

### Tests

- 104 tests passing (97 → 104: +4 fleet DAG, +3 TUI render).
- TypeScript 0 errors, ESLint 0 warnings.
- All 30+ CLI subcommands smoke-tested.
- Full codebase depth audit: 14 parallel agents × all subsystems, 25+ bugs identified and fixed.

## [1.13.1](https://github.com/Dirgha-AI/dirgha-code/compare/v1.13.0...v1.13.1) (2026-04-30)

### Bug Fixes

- reasoning_content multi-turn + /up alias ([9920e61](https://github.com/Dirgha-AI/dirgha-code/commit/9920e61a2b2244d7fde4debe2d5b5ff49c77b54b))

## [1.13.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.12.3...v1.13.0) (2026-04-30)

### Features

- **providers:** add DeepSeek native models + fix NVIDIA NIM routing ([48eb272](https://github.com/Dirgha-AI/dirgha-code/commit/48eb27211157a57d50cbc3e68ebeffb63f345239))

### Bug Fixes

- inline key setup overlay + pack update resilience + Windows update crash ([af259cc](https://github.com/Dirgha-AI/dirgha-code/commit/af259cc4112cd3be0641eeaf6253dd2e8de2f4e5))
- **tests:** update dispatch tests + add DeepSeek V4/Prover prices ([1d4856f](https://github.com/Dirgha-AI/dirgha-code/commit/1d4856f1d18abca83ad301e3be4969143c136193))

## [1.12.3](https://github.com/Dirgha-AI/dirgha-code/compare/v1.12.2...v1.12.3) (2026-04-28)

### Bug Fixes

- **slash:** /provider list reads from dispatch — adds 8 missing providers ([5a2741e](https://github.com/Dirgha-AI/dirgha-code/commit/5a2741e9177d325731292dd5302841cf6ff16565))

## [1.12.2](https://github.com/Dirgha-AI/dirgha-code/compare/v1.12.1...v1.12.2) (2026-04-28)

### Bug Fixes

- **windows:** cross-platform shell + auto readline-fallback + mount banner ([ecef403](https://github.com/Dirgha-AI/dirgha-code/commit/ecef4038249961fe3da6f73925d9a0851df2c7b0))

## [1.12.1](https://github.com/Dirgha-AI/dirgha-code/compare/v1.12.0...v1.12.1) (2026-04-28)

### Bug Fixes

- **tui:** Ink-native approval prompt — fixes tool-stall on Windows ([2612454](https://github.com/Dirgha-AI/dirgha-code/commit/26124547222fe8d556fec10b294627bdb8c7361e))

## [1.12.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.11.0...v1.12.0) (2026-04-28)

### Features

- **tui:** two-step provider→model picker + 2026-04-28 OpenRouter top models ([ceaa720](https://github.com/Dirgha-AI/dirgha-code/commit/ceaa720d93d4de00d97717516a06f3154ef510b8))

## [1.11.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.10.0...v1.11.0) (2026-04-28)

### Features

- **providers:** add 8 native providers + missing-key warning on /models switch ([4b07807](https://github.com/Dirgha-AI/dirgha-code/commit/4b078075c067eb9a0db49484c208f951b789f908))

## [1.10.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.9.0...v1.10.0) (2026-04-28)

### Features

- model-switch prompt + opencode picker + /provider skill ([587fe72](https://github.com/Dirgha-AI/dirgha-code/commit/587fe72b87a5a7f495386c859df6dff7ab35c23b))
- **tui:** connected-border tool group + DenseToolMessage (gemini parity) ([72077c7](https://github.com/Dirgha-AI/dirgha-code/commit/72077c72d5c35dd080da5574239748516aa80cbd))
- **tui:** native markdown rendering + semantic theme tokens + 5 themes ([49130b1](https://github.com/Dirgha-AI/dirgha-code/commit/49130b1ca7191b186fd3d72eb1b0943cccfeee93))

### Bug Fixes

- auto-migrate deprecated model IDs + readable theme + busy-state hint ([50c0c50](https://github.com/Dirgha-AI/dirgha-code/commit/50c0c507a390d2da17c0f8b262ca93b8bb806557))
- **tui:** busy-hint reads 'ctrl+c clear' instead of 'ctrl+c×2 exit' ([6b0f367](https://github.com/Dirgha-AI/dirgha-code/commit/6b0f367295d3a30ccc1ae8fe7911b69e561d1709))

## [1.9.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.8.1...v1.9.0) (2026-04-28)

### Features

- **providers,ask:** DeepSeek native provider + dirgha ask --cwd ([ab4351f](https://github.com/Dirgha-AI/dirgha-code/commit/ab4351f8cd9ae76973fc4af1afdfd3b3c0135ce9))

### Bug Fixes

- **audit-codebase,gitignore:** add --help handler + un-ignore dist/ ([76c3c0a](https://github.com/Dirgha-AI/dirgha-code/commit/76c3c0a31dbb9337710f195c24b2e52497d154b7))

## [1.8.1](https://github.com/Dirgha-AI/dirgha-code/compare/v1.8.0...v1.8.1) (2026-04-28)

### Bug Fixes

- **ci:** pin ossf/scorecard-action to correct v2.4.3 SHA ([b92f002](https://github.com/Dirgha-AI/dirgha-code/commit/b92f0022877a531d7b16edc9442b839e25ab518f))
- **ci:** repin three actions to verified-real SHAs ([491e799](https://github.com/Dirgha-AI/dirgha-code/commit/491e799ba239a60996a3a770052d2792be10d523))

## [1.8.0](https://github.com/Dirgha-AI/dirgha-code/compare/v1.7.15...v1.8.0) (2026-04-28)

### Features

- **scaffold:** dirgha scaffold "&lt;prompt&gt;" — instant Vite/Hono starter ([1ff456b](https://github.com/Dirgha-AI/dirgha-code/commit/1ff456b6defda145881509963b723a69b8e343bb))
- **tui:** Ctrl+C clears buffer + non-disruptive prompt queue ([12fe781](https://github.com/Dirgha-AI/dirgha-code/commit/12fe7817b16f8710fbf99f8900f3ba6fd9fc6579))

## 1.7.12 — 2026-04-28

**CI-6 — Posthog telemetry endpoint live + minimal-data schema.**

### Added

- `src_v2/telemetry/sender.ts` — Posthog-compatible sender, fires events on subcommand exit (when opt-in).
- 1s `Promise.race` cap so a slow Posthog never blocks the user.

### Changed

- Telemetry payload tightened to **5 fields** for command events (event, version, command, os, node) — no more `os_release`, `arch`, `duration_ms`. **6 fields** on errors (+ `error_class`).
- `docs/privacy/CLI-TELEMETRY.md` updated with the exact minimum data table.

## 1.7.11 — 2026-04-28

**CI-3 + CI-4 — multi-agent UX scorer + telemetry scaffold.**

### Added

- `tools/ux-scorer/run.mjs` — N-judge fleet records 5 scripted journeys via tmux, scores against `tools/ux-scorer/rubric.md`. Median ≥ 7.0 release-blocking.
- Default judge: `inclusionai/ling-2.6-1t:free`. Optional: `tencent/hy3-preview:free`, `deepseek-v4-pro`, `kimi-k2`.
- `dirgha telemetry <status|enable|disable|endpoint>` subcommand. Default OFF.

### Fixed

- ux-scorer unsets `CI`/`GITHUB_ACTIONS`/`CONTINUOUS_INTEGRATION` before launching `dirgha` inside tmux so Ink doesn't suppress dynamic output (`is-in-ci` detection).

## 1.7.10 — 2026-04-28

**CI-2 — headless Ink overlay tests + StatusBar tok/s.**

### Added

- `scripts/qa-app/ink_unit_test.mjs` extended to 11 assertions — `/help`, `/theme`, `/models` slash overlay journeys.
- `FakeStdin` upgraded to a Readable-stream mimic (Ink listens on `'readable'`, not `'data'`).
- StatusBar now actually computes `tok/s` (was a declared-but-unused prop). 4 cases covered: arithmetic, idle, zero-output, sub-250ms warmup.

### Fixed

- `tool_exec_end → done` Ink test regex allows the tool icon glyph between ✓ and "Shell".
- Ink CI-mode suppressed dynamic output → `debug:true` escape.
- `kb` test reclassified `needs: 'NETWORK'` (was sneakily network-bound).

## 1.7.9 — 2026-04-28

**CI-1 — production-grade pre-release gates + `/theme` bug fix.**

### Fixed

- `/theme` overlay race condition (1.7.8 regression): SlashComplete `onPick` and InputBox `onSubmit` both fire on Enter; explicit `setActive(null)` was overwriting `openOverlay('theme')`. Removed the explicit clear; the `useEffect` on `slashQuery=null` handles cleanup safely.

### Added

- ESLint flat config + `npm run lint` (max-warnings 25 baseline).
- `npm run license-check` (fails on GPL/AGPL/LGPL).
- Cross-OS CI matrix: ubuntu × macos × windows × Node 20/22.
- Smoke matrix tier1 gained `/theme`, `/update`, and a tool-call cell.

## 1.7.8 — never published

Tagged but pulled when `/theme` overlay race surfaced. Fixed in 1.7.9.

## 1.7.7 — 2026-04-27

### Fixed (P0 — install)

- **`npm i -g @dirgha/code` failed for every user since 1.5.x.** Two compounding issues in the publishes that came from the wrong working tree: `dependencies."@dirgha/pricing": "workspace:*"` was unresolvable outside the monorepo, and `dependencies."cli-markdown": "^1.0.0"` (unused) transitively required `cli-html@1.9.4 → boxen/fieldset@github:horosgrisa/fieldset`, a deleted GitHub repo. Both deps gone. Verified by `scripts/verify-install.sh` which packs the tarball, installs in a clean throwaway dir, and boots `dirgha --version` + `doctor` + `--help`.

### Fixed (TUI dispatch)

- **Ink TUI `handleSubmit` did not dispatch through `SlashRegistry`.** The slash picker showed all 20 commands, but Enter only ran the 5 hardcoded branches (/clear, /help, /model[s], /theme); 15 others (account, compact, config, fleet, history, init, keys, login, memory, mode, resume, session, setup, status, upgrade) were either silently sent to the LLM as user prompts (this tree) or rejected as "Unknown command" (private monorepo tree). Now `App.tsx` builds a `SlashContext` from component state and dispatches via the registry before the user-prompt path. `runInkTUI` constructs the registry via `createDefaultSlashRegistry` + `registerBuiltinSlashCommands`, mirroring `interactive.ts`.

### Added (release safety)

- **`scripts/verify-install.sh`** — pre-publish gate. Packs, installs in `/tmp/dirgha-verify-install-$$`, asserts the binary launches and `doctor` + `--help` print expected sections.
- **`scripts/prepublish-guard.sh`** — refuses publish if `_legacy_v1/` exists in cwd OR any dep value starts with `workspace:`. Catches the failure mode that put the broken 1.7.0/1.7.1/1.7.6 on npm.
- **`prepublishOnly` chain** = `prepublish-guard && build && verify-install`. A broken artifact can no longer reach npm.
- **`.github/workflows/release.yml`** — on `v*.*.*` tag push: tag-vs-package.json version match check, npm ci, all gates above, `npm publish --access public --provenance` (OIDC-signed). Manual laptop publishes are no longer the path.

### Changed

- **Quarantined v1 source tree.** `src/` and `tsconfig.json` (the legacy v1 build config) moved to `_legacy_v1/`. `src_v2/` has been the canonical tree since 1.x; the legacy tree was dead code in the repo. Recoverable via `git checkout`. `dist/` (legacy build output) deleted and gitignored.

### Added (test infrastructure)

- **Vision-loop smoke matrix.** `scripts/vision-loop.sh` (tmux PTY driver + charmbracelet/freeze for ANSI→PNG capture) + `scripts/smoke-matrix.sh` (drives every slash + subcommand, asserts on body content excluding the splash banner). 24/24 PASS.
- **Picker-flow smoke.** `scripts/qa-app/picker-flow.sh` drives `/models` end-to-end as a human would: open with /models, navigate Down × 5, Enter, then verify the confirmation message + StatusBar update + persistence on reopen. 10/10 assertions across 5 PNG frames.
- New npm scripts: `test`, `test:tui`, `test:smoke`, `verify-install`, `prepublish-guard`.
- Vitest added as devDependency.

### Fixed (tests)

- 7 stale `dispatch.test.ts` assertions updated to match `routeModel` intent: prefixed slugs (anthropic/, openai/, google/, minimaxai/, z-ai/, meta/) go via OpenRouter as the catch-all; only NIM-whitelisted exact IDs go to nvidia. Routing implementation unchanged. `npm test` now green.

### Known issues (open, not regressions)

- **Gateway `/api/auth/device/start` returns 404.** `/login` surfaces this clearly; CLI is correct, server-side endpoint missing.
- **Gateway `/account` and `/upgrade` return 401** against a stale token. CLI handles gracefully.

## 1.6.0 — 2026-04-26

### Added

- **Local model provider** — first-class llama.cpp + Ollama support. New `LlamaCppProvider` at `src_v2/providers/llamacpp.ts` (default `http://localhost:8080/v1`, `LLAMACPP_URL` override). Model ids prefixed `llamacpp/…` route there; `ollama/…` continues to route to the existing Ollama provider.
- **Setup wizard — Local option.** New "Local (llama.cpp / Ollama)" step in `dirgha setup` (option 2, right after Dirgha hosted). Auto-probes both `localhost:11434` and `localhost:8080`, lists installed models from each (`/api/tags` + `/v1/models`), and falls through with placeholder + install hints when neither server is up.
- **`dirgha doctor` — Local probes.** Added Ollama (`http://localhost:11434/api/tags`) and llama.cpp (`http://localhost:8080/v1/models`) checks; warn (not fail) when not running, since local servers are optional.
- **Hardware-aware model recommendation.** New `dirgha hardware` subcommand (alias `sysinfo` / `system`) detects CPU cores, RAM, NVIDIA VRAM, AVX2, then ranks the top 5 GGUF models that fit. The Local step in `dirgha setup` runs the same probe and surfaces top-3 download-able models when neither local server is up. Catalogue: 9 ungated Q4_K_M GGUFs from `bartowski/` and `unsloth/` on HuggingFace, refreshed Apr 2026 (Qwen 3.5, Phi-4, Gemma 4, Mistral Small 3.2). `--json` emits the full profile + recommendations.
- **Five pillars.** README intro + `package.json` description rewritten to surface the new local-models pillar alongside BYOK, parallel agents, persistent memory, and skills.

## 1.4.0 — 2026-04-25

### Added

- **Soul.** Short Markdown persona shipped at `~/.dirgha/soul.md` (override) or the default that ships with the package. Defines tone, boundaries, end-of-turn norms. 4 KB cap.
- **Multi-key BYOK pool** with priority + LRU + cooldown + atomic file lock. 17 known providers (anthropic, openai, gemini, openrouter, nvidia, fireworks, deepseek, groq, cerebras, together, deepinfra, mistral, xai, perplexity, cohere, kimi, zai). `dirgha keys pool {add,list,remove,clear}`.
- **`dirgha login --provider=<id> [--key=…]`** interactive BYOK flow with hidden prompt fallback. Mode 0600.
- **`dirgha update --check / --self / --packages [--yes]`** — npm registry probing, prompt-gated upgrade, audit-logged.
- **`dirgha models refresh`** — parallel `/v1/models` fetch across configured providers, 24 h cache.
- **TypeScript / ESM extensions API** — `~/.dirgha/extensions/<name>/index.mjs` exports a default function that calls `api.registerTool / registerSlash / registerSubcommand / on(event)`. Isolated load failures.
- **`dirgha undo [N]`** rolls back N user-turns from the most-recent session with a `.bak` snapshot. `--list / --json / --session=<id>` flags.
- **TF-IDF cosine search over the JSONL ledger** — `dirgha ledger search` defaults to ranked, `--exact` falls back to substring.
- **MCP HTTP transport** with async `bearerProvider` for OAuth token rotation per request.
- **StatusBar live tok/s readout** in green when busy ≥ 250 ms with non-zero output.
- **`dirgha cost {today,day,week,all}`** — reads the audit log, folds USD via the price registry.
- **`ask` mode** (read-only Q&A) — kernel-hook gate blocks every write tool. Cyan `[ASK]` badge.
- **34 model aliases** — `kimi`, `opus`, `sonnet`, `haiku`, `gemini`, `flash`, `deepseek`, `llama`, `ling`, `hy3`, … resolved before routing in main + resume + ask + chat + verify + fleet.
- **Workspace `git_state` injection** — branch + dirty + last 5 commits + staged diff (capped 4 KB) wired into the system prompt for interactive sessions.
- **Compaction telemetry** — `[compacted] X → Y tokens (-Z%)` banner + `kind:compaction` audit entry.
- `docs/ARCHITECTURE.md` and public usage, safety, and support documentation.

### Fixed

- **NIM streaming** silently dropped content on `deepseek-v4-flash` because the parser only recognised `delta.reasoning_content`, not `delta.reasoning`. Both keys are now accepted.
- **NIM + OR per-call timeouts** were 60 s / 120 s — too tight for multi-turn reasoning models. Bumped to 300 s.
- **Mid-session failover** previously triggered only on turn 0 errors. It now resumes from `result.messages` with `maxTurns − turnCount` budget remaining.
- **`dirgha keys set <ENV>` never reached providers** because the keystore wasn't hydrated into `process.env` at startup. Fixed; shell env still wins.
- **Login subcommand flags swallowed** by the top-level parser. Now passed through verbatim.
- **`task` tool was implemented but never registered** with the runtime tool registry. Wired in main.ts via SubagentDelegator.
- **ErrorClassifier was implemented but never instantiated.** Now wired into runAgentLoop in all three entry points.
- **`skills install <url>` flag injection** — defensively reject URLs starting with `-`.
- **Test paths hardcoded** to absolute prefixes — now portable via `import.meta.url`.

### Test floor

`npm run test:cli:offline` — **38 / 38 green in 16 s**. New suites this release: keypool (19/19), soul (17/17), update (23/23), models-refresh (24/24), extensions (29/29), nim-stream (10/10).

### Dogfood evidence

The 1.4.0 features were built using `dirgha -m hy3` as the implementation worker. The promo video at `changelog/1.4.1-promo.mp4` was authored from a brief and rendered by hyperframes.

## 0.2.0-beta.1 (2026-04-24) — new core + NVIDIA streaming fix

Second-generation CLI core under `src_v2/`, shipped as the `dirgha-v2` binary alongside the existing `dirgha` binary so users can switch on demand during the beta.

### Added (v2 core)

- Layered architecture with strict bottom-up dependency direction.
- Kernel: agent loop (ReAct + plan-execute hybrid), typed event stream, message assembly.
- Providers: unified interface + one canonical HTTP helper + adapters for NVIDIA NIM, OpenRouter (including the free-tier Ling 2.6 1T code workhorse), OpenAI, Anthropic (native Messages API), Google Gemini, Ollama, and a deprecated Fireworks shim.
- Tools: typed registry with per-model sanitisation, permission seam, diff engine, eight built-in tools (fs_read / fs_write / fs_edit / fs_ls / shell / search_grep / search_glob / git).
- Context: file-backed memory store, append-only JSONL sessions, automatic compaction via the summariser model, session branching.
- Extensions: skill loader (project / user / npm), MCP stdio client, subagent delegator + pool (with `task` tool), lifecycle hook registry.
- Surfaces: streaming terminal renderer, readline-based interactive REPL with slash commands, JSON-RPC daemon protocol + server, ACP adapter for IDE embedding.
- Safety: declarative policy engine, approval bus with pluggable subscribers, sandbox adapters for Seatbelt / Landlock (fallback) / bubblewrap / Windows / noop, hash-chained audit log.
- Intelligence: smart router (cheap vs. strong), provider-agnostic error classifier with recovery hints, cost tracker with per-session budgets, opt-in telemetry.
- Parity harness with scripted streaming / tool-call / unicode scenarios and a pluggable mock SSE server.
- Eval harness scaffold (internal regression runner, SWE-Bench / Terminal-Bench stubs, reporter).
- Integration clients: device-code auth flow, full Bucky surface (≈19 endpoints), Arniko security scanner with bootstrap helper, Dirgha Deploy projects + deployments + tarball upload + SSE log stream, entitlements check.
- Full-cycle composition flow (`plan → security scan → register → deploy → logs`).

### Fixed

- **NVIDIA NIM streaming stutter** (structural).
  Root cause: prior implementation sent `Content-Type: application/json` alongside `Accept: application/json`, breaking NIM's SSE content negotiation and producing truncated chunks. The v2 provider layer owns all HTTP headers in a single module; `Accept: text/event-stream` for streaming responses, `Content-Type: application/json` only when a request body is present, and the `extraHeaders` escape hatch explicitly rejects `accept` and `content-type` overrides. The class of bug cannot recur.

### Policy

- No source file, comment, identifier, or string literal in the v2 tree references any competing coding-agent CLI by name. Design documentation under `docs/dirgha-code/2026-04-23/` is the sole place competitor architectures are discussed, and those documents are internal reference material only.

## 0.1.0 (2026-04-20) — first public release

**Initial ship.** All surface stable; 27 slash command modules active, 85 user-facing slash commands, universal `--json` output, parallel multi-agent fleet.

### Added

- **Fleet** — parallel multi-agent in isolated git worktrees (`src/fleet/`)
  - `dirgha fleet launch <goal>` — decomposes goal, spawns N agents in parallel worktrees
  - `dirgha fleet triple <goal>` — 3 variants (conservative/balanced/bold) + judge picks winner
  - `dirgha fleet merge <agent-id>` — transient-commit 3-way apply-back (maw pattern)
  - `dirgha fleet list` / `dirgha fleet cleanup`
  - FleetPanel TUI live dashboard
- **Hub** — CLI-Anything plugin system (`dirgha hub search|install|list|remove|info|categories`)
- **Universal `--json`** — every command supports both `dirgha --json <cmd>` and `<cmd> --json`; output envelope is `{data, text, exitCode, command, timestamp, meta: {durationMs}}`
- **`/side <prompt>`** — Codex-style ephemeral sub-agent fork; doesn't pollute main history
- **Modal `/help`** — searchable overlay (type to filter, ↑↓ scroll, q/Esc close)
- **Spinner + elapsed time** on in-flight tool cells
- **Inline paste-collapse** — long pastes render as `[paste: N lines]` with first-line preview
- **Paste-burst detector** — Windows/terminal-safe; rapid `\n`-bursts coalesce instead of early-submitting
- **Fleet indicator** in status bar — `fleet × N` when ≥2 tools run in parallel
- **Auto-generated SKILL.md** on every `npm run build` (57 commands documented)
- **`__dump_spec`** — machine-readable commander introspection for tooling

### Fixed

- Tool calls piling up as "running…" — `onToolResult` now wired to agent loop
- StreamContainer event order — tools + text now interleave chronologically
- User prompt text-tearing on long pastes — width-constrained Boxes
- `dirgha hub --help` launched TUI instead of showing help (missing from SUBCOMMANDS)
- `dirgha ask` 500 — gateway URL was `/api/chat/completions` (broken) → `/api/cli/completions`
- NVIDIA BYOK model routing — added fallback chains for `minimaxai/minimax-m2.7` → `minimax-m2` → OpenRouter free tier
- Status bar `holo` phantom text removed
- Duplicate "⏳ queued" indicators
- User prompt disappearing on submit — now echoes immediately

### Removed

- 11 broken slash commands disabled (depended on missing `ctx.print` / `ctx.stream.markdown`): `/drop`, `/undo`, `/what`, `/screen`, `/scan`, `/secrets`, and all `/voice*`, `/net*`, `/fs*`, `/team*`, `/consensus*`, `/agent-*` families. Modules kept for future fix. See `docs/TUI_PARITY_ROADMAP.md`.
- 4 failing/cron GitHub Actions workflows (cost burn)

### Infrastructure

- Auto-SKILL.md regen as `postbuild` step
- `scripts/gen-skill-md.mjs` introspects commander at runtime
- `src/agent/output.ts` — shared `emit()` / `writeRaw()` / `installJsonCaptureIfEnabled()` for CLI-Anything JSON compliance

### Known issues

- NVIDIA NIM sometimes returns transient 502 — now handled by fallback chains
- Quota shows exceeded on local `dirgha status` (dev env) — honest reporting, not a bug
- TUI needs a real TTY — can't run in CI non-interactive mode (use `dirgha ask` for headless)

### Under the hood — standard terminology lock-in

Adopted industry-standard terms from the multi-agent workspace ecosystem audit (ccpm, claudio, genie, devteam, citadel, maw, agent-worktree):

| Term         | Meaning                                               |
| ------------ | ----------------------------------------------------- |
| **worktree** | Isolation unit (git worktree)                         |
| **fleet**    | Parallel agents on one goal                           |
| **subtask**  | Parallelizable stream within a fleet                  |
| **runtime**  | Compute environment (local / worktree / SSH — future) |
| **skill**    | Reusable capability bundle (CLI-Anything)             |
