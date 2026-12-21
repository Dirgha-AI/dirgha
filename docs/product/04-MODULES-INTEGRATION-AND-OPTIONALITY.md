# 04 — Modules, integration and optionality

**Status:** research + positioning working set, 21 Dec 2026 (wave S2). Grounded in
this worktree at the commit that adds it. Every number is dated and either measured
in-repo or explicitly marked target/unmeasured. No competitor names. Naming follows
the 2026-12-19 owner decision: **Dirgha** is the single product name; every other
product is a module (`Dirgha Guard (Lokahi)`, `Dirgha Scan (Arniko)`,
`Dirgha Witness (Hetu)`, `Dirgha Pay (Abundance)`, `Dirgha Mail (Machine Mail)`,
`Dirgha Computer Use (Savvy)`, `Dirgha Health (Sancho)`, `Dirgha Science/Lab`).

Sources of truth for this document: [`docs/MODULES.md`](../MODULES.md),
[`modules.manifest.json`](../../modules.manifest.json),
[`docs/compatibility/README.md`](../compatibility/README.md),
[`README.md`](../../README.md), [`docs/GUARD.md`](../GUARD.md),
[`docs/safety.md`](../safety.md), [`docs/ENTERPRISE_STACK.md`](../ENTERPRISE_STACK.md),
and the code paths cited in each section. Every path cited here was checked to exist
in this worktree (see §5).

---

## 1. Module map & integration status

### 1.1 Canonical map (`modules.manifest.json` + `docs/MODULES.md`)

`modules.manifest.json` (`schema: "dirgha.modules.v1"`, `updatedAt: 2026-12-19`) is
the canonical source of truth, validated against `design/modules.schema.json`.
`dirgha modules` (alias `dirgha --modules`, source
`src/cli/subcommands/modules.ts`) lists modules, recorded versions, licences and
honest local presence; detection only reads files and scans `PATH` entries and never
executes a detected binary. `npm run modules:check` (`scripts/check-modules-manifest.mjs`)
and `npm run test:modules` validate the manifest and docs coverage.

| ID | Display name (repo alias) | Status | Manifest version | In-repo integration home(s) |
|---|---|---|---|---|---|
| `dirgha` | Dirgha (`dirgha`) | **built-in** | 2.2.8 (`package.json`) | `bin/dirgha.mjs`, `src/cli/`, `src/kernel/`, `src/tools/`, `src/gateway/`, `app_server/`, `desktop/`, `packages/control-plane/`, `crates/` |
| `avatars` | Dirgha Avatars (`dirgha`) | **built-in** | 2.2.8 | `packages/control-plane/src/avatars/`, `src/cli/subcommands/avatar.ts`, `docs/architecture/AVATARS.md`, `docs/architecture/AVATARS-RELAYS.md` |
| `receipts` | Dirgha Receipts (`dirgha`) | **built-in** | 2.2.8 | `src/receipts/`, `src/evidence/`, `src/cli/subcommands/evidence.ts`, `src/cli/subcommands/receipt.ts`, `docs/receipts.md` |
| `lab` | Dirgha Lab (`dirgha`) | **built-in** | 0.1.0 (`packages/lab-sdk/package.json`) | `packages/lab-*` (20 packages), `src/cli/subcommands/lab.ts`, `src/modules/lab/index.ts`, `docs/lab/QUICKSTART.md` |
| `guard` | Dirgha Guard (Lokahi) (`lokahi`) | **bundled** | 1.3.3 | `crates/lokahi-gate/`, `extensions/firefox-mv3/lokahi_gate.wasm`, `src/safety/`, `src/safety/guard/`, `src/sdk/`, `src/gateway/`, `src/approvals/`, `src/cli/subcommands/guard.ts`, `src/cli/subcommands/policy.ts`, `src/modules/lokahi/` |
| `scan` | Dirgha Scan (Arniko) (`arniko`) | **separate** | 0.2.3 (Cargo 0.2.0; tag `v0.3.0-pilot.1`) | `src/cli/subcommands/scan.ts`, `src/modules/arniko/`, `src/security/builtin-secret-scanner.ts`, `src/security/arniko-hooks.ts`, `crates/arniko-audit/`, `packages/control-plane/src/scans/` |
| `computer-use` | Dirgha Computer Use (Savvy) (`savvy`) | **separate** | `null` (unverified) | `src/mcp/savvy-mcp.ts`, `src/cli/subcommands/savvy.ts`, `src/cli/subcommands/computer.ts`, `src/savvy/`, `app_server/savvy.py`, `desktop/src/features/settings/SavvySettings.tsx`, `desktop/src/features/computer/`, `mobile/www/computer/` |
| `pay` | Dirgha Pay (Abundance) (`abundance`) | **separate** | 0.1.1 | `src/modules/abundance/index.ts`, `src/spend/`, `src/cli/subcommands/spend.ts`, `packages/control-plane/src/spend/`, `packages/control-plane/src/billing/` |
| `science` | Dirgha Science (`science`) | **separate** | `null` (unverified) | `packages/science-kit/`, `src/cli/subcommands/science.ts`, `desktop/src/features/science/`, `desktop/src-tauri/src/science_runs.rs` |
| `witness` | Dirgha Witness (Hetu) (`hetu`) | **separate** | `null` (unverified) | Anchor hook contract only: `src/receipts/chain.ts` (`AnchorHook`), `docs/receipts.md`, `src/identity/adapters.ts` |
| `mail` | Dirgha Mail (Machine Mail / MIMP) (`machine-mail`) | **separate** | `null` (unverified) | Contract only: `docs/GUARD.md` adapter contract, `src/approvals/adapters.ts` + `docs/APPROVALS.md` (`mail` surface), `src/identity/adapters.ts` |
| `health` | Dirgha Health (Sancho) (`sancho`) | **separate** | `null` (unverified) | Contract only: `docs/GUARD.md` adapter contract, `src/approvals/adapters.ts` + `docs/APPROVALS.md` (`sancho` surface), `docs/DESIGN.md` |

Status definitions (`docs/MODULES.md`):

- **built-in** — implemented and shipped inside `@dirgha/code`.
- **bundled** — an upstream module artifact is pinned and shipped inside
  `@dirgha/code` while the standalone repository continues separately.
- **separate** — installed independently from its repository or package; Dirgha does
  not auto-install or start it.

Honest version notes:

- `unknown`/`null` means no version is verified in this repository; the manifest
  records `version: null` and `source: null` rather than guessing.
- Known drift is recorded in `docs/MODULES.md` and
  `docs/compatibility/manifest-2026-12-21.json`: Guard's package (1.3.3) is ahead of
  its latest tag (`v1.3.2`); Scan's package (0.2.3), Cargo workspace (0.2.0), latest
  tag (`v0.3.0-pilot.1`) and in-repo `ARNIKO_MODULE_VERSION` (`"0.3.0"`,
  `src/modules/arniko/scan-profile.ts`) do not agree. The compatibility manifest
  records `lokahiExternalCompatibility: false` and `arnikoExternalCompatibility: false`.
- **Docs table drift (verified 21 Dec 2026):** the module table in `docs/MODULES.md`
  still lists Dirgha / Avatars / Receipts at **2.2.3**, while
  `modules.manifest.json` and `package.json` both say **2.2.8**. `docs/MODULES.md`
  also says Guard is 1.3.3 (matches). Treat the manifest/package.json as canonical;
  the table should be refreshed (see §4, R7).

### 1.2 Built-in modules

#### Dirgha (core) — always-on

The core is the CLI/TUI (`bin/dirgha.mjs`, `src/cli/main.ts`, lazy subcommand barrel
`src/cli/subcommands/index.ts`), the TypeScript agent kernel (`src/kernel/`,
`src/tools/`), the loopback gateway (`src/gateway/`), the desktop shell + Python
sidecar (`desktop/`, `app_server/`), the web console/mobile surfaces, and the Rust
crates (`crates/`). It cannot be disabled and is the only always-on module.

#### Dirgha Avatars — built-in, control-plane + local CLI

- Control plane: `packages/control-plane/src/avatars/` (20 files) — `routes.ts`,
  `store.ts`, `team-store.ts`/`team-routes.ts`, `memory-store.ts`/`memory-routes.ts`,
  `computer-store.ts`/`computer-routes.ts`, `relay-store.ts`/`relay-routes.ts`,
  `relay-brief.ts`, `relay-evaluator.ts`, `captain-apply.ts`, `cost-ledger.ts`,
  `templates.ts`, `role-models.ts`, `ssh-config.ts`, `observability.ts`/
  `observability-routes.ts`. Routes are workspace-scoped under
  `/api/v1/workspaces/:wid`; reads need `viewer`, mutations need `approver` + CSRF
  (`packages/control-plane/src/avatars/routes.ts`). Registered from
  `packages/control-plane/src/routes.ts`.
- Design: `docs/architecture/AVATARS.md` (data model, API table, templates) and
  `docs/architecture/AVATARS-RELAYS.md`; routines execute through the durable runner
  (`docs/architecture/DURABLE-RUNS.md`).
- CLI: `src/cli/subcommands/avatar.ts` — `dirgha avatar <list|create|show|set-instructions|remove|export|import|computer>`;
  local store is `~/.dirgha/avatars.json` (schema version 1, atomic writes).
- Budget wiring: avatar/team/relay budgets feed the shared Spend Authority through
  `packages/control-plane/src/spend/service.ts` and `apply.ts` (see §1.4 Pay/Spend).

#### Dirgha Receipts — built-in, offline verifiable

- Canonical format, hash chain, Merkle checkpoints, trust store and verifier:
  `src/receipts/` (`canonical.ts`, `receipt.ts`, `schema.ts`, `chain.ts`,
  `merkle.ts`, `trust-store.ts`, `adapters.ts`, `index.ts`).
- Evidence ledger/capture/decision receipts: `src/evidence/` (`ledger.ts`,
  `checkpoint.ts`, `canonical.ts`, `capture.ts`, `decision-receipt.ts`, `index.ts`).
- CLI: `dirgha evidence export|verify|path` (`src/cli/subcommands/evidence.ts`) and
  `dirgha receipt verify --in <file>` (`src/cli/subcommands/receipt.ts`). Output is
  machine-readable JSON with an honest `state` (`verified`, `legacy-unchecked`,
  `failed`). Docs: `docs/receipts.md`.
- Integration: `src/receipts/chain.ts` exposes an optional `AnchorHook` for Dirgha
  Witness anchors; `src/identity/adapters.ts` exposes `scienceTrustStoreAdapter` and
  key-migration contracts for Guard/Witness/Mail.
- Automatic CLI evidence capture (`queueEvidenceCapture` in `src/cli/main.ts`) runs
  only when the opt-in governed module host is active (`DIRGHA_GOVERNED_MODULES=1`,
  see Guard module host below); otherwise the verifier commands remain available
  without capture.

#### Dirgha Lab — built-in, offline automation layer

- 20 workspace packages under `packages/lab-*` (`lab-assay`, `lab-bench`,
  `lab-campaign`, `lab-compiler`, `lab-conformance`, `lab-console`, `lab-contracts`,
  `lab-drivers`, `lab-eln`, `lab-evidence`, `lab-fleet`, `lab-ops`, `lab-optimize`,
  `lab-packs`, `lab-protocols`, `lab-runtime`, `lab-sdk`, `lab-shadow`, `lab-sim`,
  `lab-supervised`). Public SDK: `packages/lab-sdk/package.json` (`@dirgha/lab-sdk`
  0.1.0, private).
- CLI: `dirgha lab` (alias `wetlab`) in `src/cli/subcommands/lab.ts`; a launcher that
  imports the built SDK entry
  `packages/lab-sdk/dist/packages/lab-sdk/src/index.js` and passes argv to
  `runCli`. If the SDK is not built it prints
  `Dirgha Lab SDK is not built. Run \`npm run build:lab-sdk\` before using \`dirgha lab\`.` and
  exits 1 — no silent fallback.
- Module host adapter: `src/modules/lab/index.ts`; docs: `docs/lab/QUICKSTART.md`,
  runnable `examples/lab-workcell/`. README: physical execution is opt-in,
  approval-gated and fail-closed (stop/estop priority); supervised SDK execution is
  offline-only in this release; no hardware is required for the test suites.

### 1.3 Bundled module

#### Dirgha Guard (Lokahi) — bundled policy engine, pinned WASM

**Standalone vs in-repo.** The standalone source is
`github.com/Dirgha-AI/lokahi`; `@dirgha/code` pins the gate WASM at
`extensions/firefox-mv3/lokahi_gate.wasm` (the manifest's `detect` path) and
`profiles/modules.json` pins the module artifact digest. `dirgha modules` reports
Guard as present from the pinned WASM. Compatibility is not claimed externally
until a tagged 1.3.3 exists (`docs/compatibility/README.md`).

**Gate engine and WASM.**

- `crates/lokahi-gate/src/lib.rs` — the Rust policy engine: rules `SEC-001`..`SEC-018`
  (prompt-injection/role override, URL-beacon exfiltration, DNS tunneling, SSRF to
  cloud metadata/loopback control planes, path traversal/credential files, destructive
  or obfuscated shell commands, raw secrets/high-entropy tokens, robot kinematics,
  S0/S1/S2 safety classes), the 45,000 ms Ahimsa timeout (`AHIMSA_TIMEOUT_MS`),
  2-of-3 swarm dissent freeze, BLAKE3 + Ed25519 signed audit ledger with external
  key custody, and WebAssembly C-ABI exports.
- `src/safety/policy.ts` — `evaluateLokahiGateSync(payload, isS2Critical)` loads and
  caches the WASM instance once per process, encodes the payload, allocates memory,
  calls `lokahi_c_abi_evaluate_utf8`, and frees. Missing, malformed, throwing or
  unknown verdicts return `{ allowed: false, reason: "lokahi_gate_unavailable" }`
  (fail closed). `docs/safety.md`: there is no environment-variable bypass;
  `DIRGHA_ALLOW_UNGATED` is ignored.
- `src/safety/lokahi-runtime.ts` — `createRuntimePermissionEngine`:
  - `off` → `DefaultPermissionEngine` only (no WASM, no manifest, no Lokahi deny).
  - `advisory` → evaluates manifest (if configured), WASM gate and policy rules; on a
    would-deny it calls `onAdvisory` (`[lokahi:advisory] would deny ...`) and returns
    the default engine decision (never blocks).
  - `enforce` → any manifest error, WASM deny/unavailable or policy deny returns
    `{ allowed: false }` (fail closed); optional manifest policy and argument-level
    constraints (`evaluateToolArgConstraints`) are checked.
  - `checkCall(call)` first runs the Arniko hook (`checkArnikoToolGuard`) and then
    extracts tool intent (`extractToolIntent`, including Savvy intent classes).
- `src/safety/lokahi-crypto.ts`, `src/safety/lokahi-conformance.ts`,
  `src/safety/offline-policy.ts` — RFC-8785 JCS + Ed25519 manifest signing/verification,
  argument constraints, offline policy bundles with expiry/revocation.

**SDK (`src/sdk/`).**

- `src/sdk/gate.ts` — `DirghaGate` with modes `developer | safe-dev | strict`
  (default `strict`): computes a SHA-256 action digest, allows everything in
  `developer`, checks `allowedTools` (REFUSE rule 5) and forbidden patterns
  (REFUSE rule 7), escalates irreversible actions in `strict` to
  `onApprovalRequest` or returns `ESCALATE` rule 14; `execute()` helper.
- `src/sdk/stream-guard.ts` — `DirghaStreamGuard.inspectChunk()` inspects streaming
  tool-call deltas and returns a `[Lokahi GATE REFUSAL]` chunk when the gate denies.
- `src/sdk/types.ts`, `src/sdk/index.ts`, `src/sdk/middleware/vercel.ts`,
  `src/sdk/middleware/mcp.ts` — types and framework middleware adapters. The SDK is an
  opt-in library import; the CLI does not auto-wire it. Note: `DirghaGate` is a
  separate TypeScript rule shim and does **not** invoke the WASM gate.

**Canonical Guard surface, explain trace and decision log (`src/safety/guard/`).**

- `engine.ts` — `createGuard({ cwd })` evaluates the deny-wins permission rule set
  (built-ins + `~/.dirgha/permissions.json` + `.dirgha/permissions.json` + extra
  module rules) with a deterministic explain trace and `policyVersion` digest;
  malformed calls/rules/evaluation errors fail closed with frozen synthetic rule ids.
- `decision-log.ts` — versioned, append-only, hash-chained JSONL
  (`dirgha.guard.decision-log.v1`); default path `DIRGHA_GUARD_LOG` or
  `~/.dirgha/audit/guard-decisions.jsonl`; opening an existing log validates the
  whole chain first; each append also writes a `permission_decision` entry through
  `src/safety/decision-audit.ts` so `dirgha audit` sees Guard decisions. **Honest
  limit (`docs/GUARD.md`):** the chain is unsigned; pin `expectedHead`/`expectedCount`
  to detect tail truncation.
- `adapters.ts` — `GuardAdapter<TCall>` (`check`/`enforce`) and concrete adapters:
  `createToolCallGuardAdapter` (CLI/runner `ToolCall`), `createMcpGuardAdapter`,
  `createSavvyGuardAdapter` (`savvy_*` tools). `enforce()` logs when a log is
  configured; a log/audit write failure downgrades allow/ask to deny
  (`guard.audit_unavailable`) — fail closed. Mail and Health (Sancho) adapters are
  documented contracts; their wiring lives in the separate modules (`docs/GUARD.md`).
- `masking.ts`, `explain.ts`, `types.ts`, `index.ts` — redaction labels, trace
  hashing, types.
- CLI: `dirgha guard check|explain|verify-log` (`src/cli/subcommands/guard.ts`);
  `check`/`explain` evaluate the canonical permission-rule engine only — WASM/manifest
  gates stay in the runtime permission engine when a profile enables them. With
  `--log=<file>` the record is appended and a write failure fails closed.
- Docs: `docs/GUARD.md`; tests `src/safety/guard/__tests__/guard.test.ts`.

**Approvals (`src/approvals/`, `docs/APPROVALS.md`).**

- Canonical `dirgha.approval/v1` model (`src/approvals/model.ts`), append-only
  hash-chained local queue at `~/.dirgha/approvals/queue.jsonl` (`store.ts`),
  waiting/expiry (`wait.ts`), and surface adapters (`adapters.ts`:
  `createLocalApprovalAdapter`, `createHttpApprovalAdapter`, `createSurfaceAdapters`
  binding `desktop`, `web`, `cli`, `mail`, `sancho` to one backing queue).
- S2 approvals: Ed25519 signature over the exact action from a configured approver
  in `DIRGHA_APPROVER_PUBLIC_KEYS`, 45-second default expiry, replay nonce defence
  (`docs/safety.md`, `crates/lokahi-gate/src/lib.rs`, `src/safety/lokahi-conformance.ts`).

**Gateway (`dirgha gateway`).**

- `bin/dirgha.mjs` handles `gateway` (alias `proxy`), default `127.0.0.1:8080`, and
  starts `dist/gateway/server.js` (`src/gateway/server.ts`). If `dist` is not built it
  exits with `Gateway dist not built. Run 'npm run build' first.` The experimental
  native path (`--engine native` / `--experimental-rust-gateway`) explicitly says it
  does not proxy upstream LLM traffic.
- `src/gateway/interceptor.ts` — `evaluateInterceptedToolCall(toolName, args, cwd)`
  classifies the call, marks `delete`/`exec` as S2-critical, calls
  `evaluateLokahiGateSync`, then evaluates the workspace `PolicyEngine`, then logs
  the verdict through the signed workspace audit ledger (`logActivity`). Called from
  `src/gateway/upstream-proxy.ts` (non-streaming and tool-call blocks) and
  `src/gateway/streaming.ts` (buffered SSE tool-call blocks; fail closed). The
  interceptor does **not** read `modules.lokahi.mode` — starting the gateway is
  itself the opt-in, and once running every intercepted tool call is gated.
- `src/gateway/AGENTS.md`, `docs/gateway/ARCHITECTURE.md`.

**Profiles and org lock.**

- `src/safety/modules-config.ts` — `PROFILE_PRESETS` for `developer` (default),
  `safe-dev`, `team`, `enterprise`, `robotics`; `resolveModulesConfig` merges
  `profile preset → user/project config → env → CLI flags → org policy lock`.
  Flags: `--profile`, `--lokahi`, `--lokahi=<off|advisory|enforce>`,
  `--lokahi-mode=`, `--no-lokahi`, `--arniko`, `--no-arniko`, `--no-gpu`; env:
  `DIRGHA_PROFILE`, `DIRGHA_LOKAHI_MODE`, `DIRGHA_LOKAHI_MANIFEST`,
  `DIRGHA_LOKAHI_PUBKEY`, `DIRGHA_ARNIKO`, `DIRGHA_GPU_MARKET`.
- Org lock: `loadOrgPolicyLock` reads `DIRGHA_ORG_POLICY` or
  `/etc/dirgha/policy.json`. If `DIRGHA_ORG_POLICY` is set but missing/malformed it
  returns a locked `enforce` policy (fail closed). A lock raises the floor to
  `minLokahiMode` (default `enforce`), sets `modules.lokahi.locked`, applies
  `manifestPath`/`publicKeyPath`, and errors if the caller passes `--no-lokahi` or
  (when `requireArniko`) `--no-arniko`; callers exit 1 on `errors`.
- CLI aliases: `dirgha policy` (alias `dirgha lokahi`) in
  `src/cli/subcommands/policy.ts` — `status`, `keygen`, `init`, `sign`, `verify`,
  `approve`, `evidence`, `offline-sign`, `offline-verify`. `status` prints the
  active profile, org-lock flag, gate mode, manifest/key path, Arniko on/off,
  Ahimsa, GPU market and any policy errors. `docs/ENTERPRISE_STACK.md` documents the
  org-lock scenario.
- README progressive-governance table (lines 63–71): `developer` (default) Off/Off;
  `safe-dev` Advisory (log only)/Off; `team` Enforced (fail-closed)/Pre-commit scan;
  `enterprise` Enforced + signed manifests/Pre-commit and write guard; `robotics`
  Enforced + S2 human approval/On. See §2.1 for the exact code presets and the
  signed-manifest nuance.

**Opt-in governed module host (`src/modules/`).**

- `src/modules/runtime.ts` — `createCliModuleHost` returns `null` unless
  `DIRGHA_GOVERNED_MODULES=1`. With it set, five env vars are required
  (`DIRGHA_LOKAHI_URL`, `DIRGHA_LOKAHI_TOKEN`, `DIRGHA_LOKAHI_ARTIFACT_DIGEST`,
  `DIRGHA_LOKAHI_SIGNATURE_REF`, `DIRGHA_POLICY_DIGEST`); config/init failures throw
  and never fall back to ungoverned tools. The host registers
  `createLokahiModule` (`src/modules/lokahi/index.ts`, AuthZEN HTTP backend) and,
  when `DIRGHA_LAB_MODULE=1`, `createLabModule`; `requiredModules` are enforced by
  `src/modules/host.ts`. Module manifests declare resource budgets (Lokahi:
  `maxRssMb: 512`, `startupBudgetMs: 5000`, `decisionBudgetP95Ms: 50`; Lab: 256 /
  5000 / 25; see §3.2 — declared budgets, not measurements).
- `src/modules/index.ts`, `contracts.ts`, `decisions.ts`, `host.ts` — the standalone
  module host contract (four canonical decisions, evidence bundles, lifecycle).

### 1.4 Separate modules

#### Dirgha Scan (Arniko) — separate full scanner; local scan engine ships in-repo

**Manifest status:** `separate` — full scanner built from
`github.com/Dirgha-AI/arniko` (`pnpm link --global`, not published to npm); detect
command `arniko`; commands `["dirgha scan"]`.

**What ships in this repo (the local scan engine):**

- CLI: `dirgha scan [path]` (alias `dirgha arniko`) in
  `src/cli/subcommands/scan.ts`. Flags: `--builtin` (only
  `dirgha-builtin-secrets`), `--sarif` (OASIS SARIF v2.1.0), `--json`,
  `--scanners=gitleaks,semgrep,trivy,dirgha-builtin-secrets`, `--profile=local|service`.
  Exit codes: `0` = at least one scanner completed with no findings; `1` = findings
  or usage/policy error; `2` = no scanner completed, so nothing about the target is
  proven. `--profile service` is refused locally with a message to use the Arniko
  module backend or HTTP client.
- Engine: `src/modules/arniko/local-scan.ts` — `runArnikoScan`, `toSarifV210`,
  `scanReportToFindingsDocument`, `createLocalArnikoBackend`. Local scanners come
  from the single profile definition `src/modules/arniko/scan-profile.ts`
  (`local`: `dirgha-builtin-secrets`, `gitleaks`, `semgrep`, `trivy`; `service`
  tool list: `opengrep`, `trufflehog`, `trivy`, `bandit`, `betterleaks`).
- Built-in scanner: `src/security/builtin-secret-scanner.ts`
  (`dirgha-builtin-secrets`) — zero-dependency regex secret/credential scanner with
  redacted matches, skips symlinks, binary extensions, `.git`, `node_modules`,
  `dist`, `target`, `vendor`, coverage, `.next`, `.playwright-cli`; caps:
  `MAX_SCAN_FILES = 2000`, `MAX_SCAN_FILE_BYTES = 512 * 1024`; `excludeTests` option
  used by the pre-commit hook.
- External orchestration: `gitleaks`, `semgrep`, `trivy` are run with `execFile`
  (`timeout: 60_000`, `maxBuffer: 10 * 1024 * 1024`), parsed from their JSON output,
  version-probed with `<bin> --version` (recorded `null` if unavailable). **Honest
  missing-tool reporting:** `ENOENT` → status `skipped_cli_missing` with zero findings
  and detail `... CLI not found on PATH; install ...`; malformed output → status
  `error` with `malformed: true` (never a clean pass). SARIF driver name is
  `dirgha-arniko/<scanner>` with the live package version from `package.json`.
  `scanReportToFindingsDocument` emits schema `arniko.findings/2` with
  `durationMs: null` (no timing is recorded today).
- Runtime hooks: `src/security/arniko-hooks.ts` — `checkArnikoToolGuard(call, modules, cwd)`
  returns `allowed: true, reason: "arniko disabled"` immediately when
  `modules.arniko.enabled` is false. When enabled:
  - `onAgentOutput` scans `fs_write` / `fs_edit` / `transactional_write` payloads
    with `scanTextForSecrets` and blocks severity `error` findings;
  - `onPreCommit` intercepts `git` commit/push or `shell` running `git commit`/`git push`
    and runs `scanDirectoryForSecrets(cwd, { excludeTests: true })`, blocking
    severity `error` findings.
- Module adapter: `src/modules/arniko/index.ts` — evidence producer only; validates
  `arniko.findings/2`, accounts for scanner coverage and skipped/failed scanners,
  never grants permission and never calls a finding "clean". `artifact.ts` stages the
  digest-pinned artifact (signature ref `arniko-release-unassigned` until signed).
  Manifest resources: `maxRssMb: 1024`, `startupBudgetMs: 10_000`,
  `decisionBudgetP95Ms: 30_000` (declared, not measured).
- Rust crate: `crates/arniko-audit/src/lib.rs` — SARIF v2.1.0 normalizer, CycloneDX
  1.6 / EU CRA VEX evidence, deterministic (non-generative) AST patching, ingesting
  Gitleaks/Semgrep/Trivy/CycloneDX outputs; credential-bearing snippets are redacted.
- Control plane ingest: `packages/control-plane/src/scans/ingest.ts` and
  `routes.ts` ingest SARIF, CycloneDX, arniko JSON, OpenVEX or CSAF into release
  evidence bundles pinned to the exact upstream document.
- Fixture repo for local tests:
  `src/modules/arniko/__tests__/fixtures/small-repo/` (`clean.ts`, `NOTICE.md`).
- Docs/version honesty: `docs/MODULES.md`; `docs/compatibility/README.md` (drift);
  `docs/ENTERPRISE_STACK.md` ("Arniko Bridge", opt-in, off by default).

#### Dirgha Computer Use (Savvy) — separate, opt-in, default off

**Manifest status:** `separate` — `pip install dirgha-savvy` then
`dirgha savvy enable`; detect command `savvy` or env `SAVVY_BIN`; commands
`["dirgha savvy"]`. Dirgha never auto-installs or starts it.

- Preference + detection: `src/mcp/savvy-mcp.ts` — `SAVVY_MCP_SERVER_NAME = "savvy"`,
  `SAVVY_MCP_TIMEOUT_MS = 120_000`, `SAVVY_INSTALL_HINT = "pip install dirgha-savvy"`.
  `readSavvyEnabled()` reads `~/.dirgha/config.json`; missing/unreadable/malformed
  or non-boolean values mean disabled; only `savvy.enabled === true` enables it.
  `detectSavvy()` scans `SAVVY_BIN` (authoritative when set; a broken override
  reports not installed rather than falling back) or `PATH`, never executing
  anything. `applySavvyMcpInjection()` is a no-op when disabled (detection is
  skipped entirely), never overrides an explicit `savvy` MCP server, and returns a
  warning without throwing when enabled but the executable is missing.
- Lazy load: `src/cli/main.ts` (`lazyLoadMcp`, lines ~715–783) calls
  `applySavvyMcpInjection(merged, { enabled: readSavvyEnabled() })`; only when the
  resulting `specs` map is non-empty does it import `src/mcp/loader.ts` and load
  MCP servers. The loader is triggered on the first tool-registry lookup, so startup
  never blocks on MCP. When enabled + present, the injected spec is
  `{ command: <detected savvy>, args: ["mcp"], timeoutMs: 120_000 }`; the default MCP
  per-request timeout is 30,000 ms (`src/mcp/loader.ts`).
- CLI preference: `src/cli/subcommands/savvy.ts` — `status [--json]`, `enable`,
  `disable`. Writes `savvy.enabled` atomically (temp file + rename), preserving all
  other keys including siblings inside `savvy`; malformed JSON is rewritten with a
  stderr warning. Enabling only records the preference; if the binary is missing it
  says nothing will be started and Dirgha does not install it.
- CLI engine surface: `src/cli/subcommands/computer.ts` — `dirgha computer status|start|pause|stop|inject|respond|events|screenshot`
  through the approval bus (`start`, `inject`, approving require approval; in
  non-interactive JSON mode they fail closed with `APPROVAL_REQUIRED`; pause/stop/deny
  never prompt). Missing engine hint: install Savvy or set `SAVVY_BIN` /
  `DIRGHA_SAVVY_URL`.
- Bridge: `src/savvy/` — `bridge.ts` resolves HTTP when `DIRGHA_SAVVY_URL` is set,
  process adapter when a Savvy executable is installed, otherwise an honest
  unavailable client whose `health()` reports the reason and every operation throws
  `SavvyBridgeError("engine_unavailable")` (fail closed, nothing pretends to run);
  `contract.ts`, `approval.ts`, `processAdapter.ts`, `httpAdapter.ts` (120 s default
  timeout), `redact.ts`, `fakeAdapter.ts`. `src/savvy/AGENTS.md`,
  `docs/savvy/SURFACES.md`.
- Desktop: `desktop/src/features/settings/SavvySettings.tsx` (settings anchor
  `settings-savvy`, `desktop/src/features/settings/settingsAnchors.ts`) — default
  off; reads `savvy/status` on mount and writes via `savvy/set-enabled`
  (`{ enabled: boolean }`); falls back to `localStorage` key
  `dirgha.savvy.enabled` only when the sidecar is unreachable and says so; never
  installs, probes or starts Savvy. Types generated in
  `desktop/src/generated/app-server.ts` and `protocol/app-server.schema.json`.
  Desktop computer-use panel: `desktop/src/features/computer/` (`ComputerUsePanel.tsx`,
  `savvyClient.ts`, `savvyBrowserAdapter.ts`, `useComputerTask.ts`, `redact.ts`).
  Mobile: `mobile/www/computer/` (`computer-view.js`, `fake-client.js`).
- Sidecar bridge: `app_server/savvy.py` mirrors the CLI rules exactly (default off,
  detection never executes, `SAVVY_BIN` authoritative, atomic write preserving keys,
  never installs/probes/starts). RPC methods in `app_server/server.py`:
  `savvy/status` → `savvy.get_savvy_status()`, `savvy/set-enabled` validates a
  boolean `enabled` (else JSON-RPC error `-32602`) → `savvy.set_savvy_enabled()`.
  Tests: `app_server/test_savvy.py`,
  `desktop/src/features/settings/SavvySettings.test.tsx`.
- Guard integration: `createSavvyGuardAdapter` in `src/safety/guard/adapters.ts`;
  Savvy intent classes in `src/safety/lokahi-runtime.ts` (`savvy_observe`,
  `savvy_decide`, `savvy_plan`, `savvy_stop` are reads; `savvy_act`, `savvy_replay`
  are exec and keep the normal approval step).
- Config default: `DEFAULT_CONFIG.savvy` is `{ enabled: false }` (`src/cli/config.ts`);
  `--clean` mode forces `merged.savvy = { enabled: false }` and strips hooks/MCP/skills.
  `src/cli/config.ts` notes the lazy MCP loader reads the **user** config directly via
  `readSavvyEnabled()` rather than the merged project config (a project config cannot
  enable desktop control).

#### Dirgha Pay (Abundance) and Spend/Billing — separate payment rail; local spend authority in-repo

**Manifest status:** `pay` is `separate` — Abundance 0.1.1, tagged `v0.1.1`,
optional payment rail, source install from `github.com/Dirgha-AI/abundance`
(`@dirgha/abundance`, `abundance` CLI); detect command `abundance`; no commands.
`docs/compatibility/README.md`: tagged, no live-settlement claim; Dirgha mock billing
is test-only.

**In-repo integration points:**

- Local shared Spend Authority: `src/spend/` (`ledger.ts`, `policy.ts`, `crypto.ts`,
  `keyfile.ts`, `verify.ts`, `types.ts`, `index.ts`). CLI `dirgha spend` in
  `src/cli/subcommands/spend.ts`: `status`, `create-envelope`, `authorize`/`reserve`,
  `commit`, `release`, `export`, `verify`, `keygen`. Mutating commands are dry-run by
  default (in-memory snapshot, `dryRun: true`) and require `--apply` to persist; zero
  or missing caps fail closed; default ledger `~/.dirgha/spend/ledger.db`; local
  ledger only, no payment rails, no custody.
- Control plane: `packages/control-plane/src/spend/service.ts` wires avatar, team and
  relay budgets to the shared Spend Authority ledger (`src/spend/ledger.ts`) with
  idempotent reserve/commit/release, hierarchical team envelopes, approval-gated cap
  raises and signed ledger audit links; per-workspace ledger file beside the
  control-plane SQLite DB; local internal usage credits only, never user funds.
  `packages/control-plane/src/spend/apply.ts` applies approved budget raises exactly
  once and fails closed on replay (`already_applied`).
- Billing: `packages/control-plane/src/billing/` (`routes.ts`, `provider.ts`,
  `mock-provider.ts`, `razorpay-api.ts`, `verify.ts`, `scheduler.ts`, `reconcile.ts`,
  `entitlements.ts`) — checkout sessions and HMAC-verified, idempotent webhooks;
  provider calls use real HTTPS with bounded timeout and return a clean `503` when
  credentials are absent; webhooks verify `rawBody`; idempotency marker inserted
  before state mutation.
- Module adapter: `src/modules/abundance/index.ts` — non-custodial; maps a payment
  intent to Abundance's evaluation seam and returns canonical decision + evidence
  (`abundance.authorization/1`, `abundance.settlement/1`); never signs, holds funds,
  executes a payment, or creates/signs a Dirgha decision receipt. Manifest resources:
  `maxRssMb: 128`, `startupBudgetMs: 5000`, `decisionBudgetP95Ms: 1000` (declared).
- Spend effect in the governed module runtime: `DIRGHA_ACTION_EFFECT=spend` requires
  `DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR`, `DIRGHA_CURRENCY`, `DIRGHA_SPEND_WINDOW`
  (`src/modules/runtime.ts`).

#### Dirgha Science — separate per manifest; science-kit + desktop inspector in-repo

**Manifest status:** `science` is `separate` — version `null`, detect command
`dirgha-science`, install from `github.com/Dirgha-AI/science` (`pip install .`;
`dirgha-science` CLI); commands `["dirgha science"]`.

**In-repo integration points:**

- `packages/science-kit/` — Python package `science-kit` 0.2.0.dev0
  (`packages/science-kit/pyproject.toml`, script `science-kit`, requires Python ≥3.11,
  stdlib-only core; optional extras `signing`, `quantum`). README status: **P0**
  (spec + core primitives + conformance tests; agent loop lands in P1). Primitives:
  sealed evaluators, hash-chained signed run envelopes, VeriQ evidence packs, offline
  verify, `init/conformance/run/verify/pack/paper` CLI. Honest limits from the
  README: evaluators execute local code (run only trusted tasks); sandboxing and
  policy gates are P2; dev receipt scheme is HMAC-SHA256 and Ed25519 signing is
  planned before public release. Docs under `packages/science-kit/docs/`.
- CLI launcher: `src/cli/subcommands/science.ts` (`dirgha science`, alias `sci`) —
  spawns `python -m science_kit.cli` with argv passthrough; resolves
  `packages/science-kit` from cwd, `../../packages/science-kit`, or the module
  relative path; `SCIENCE_KIT_PYTHON` overrides the interpreter; if the package is
  not found it prints `science-kit package not found (expected packages/science-kit)`
  and exits 1.
- Desktop inspector: `desktop/src/features/science/SciencePanelPage.tsx`,
  `scienceTransport.ts`, `SciencePanel.module.css` — read-only page over a
  user-picked runs folder (`<root>/<task>/<run>/`); truthful states only (no folder
  picked, reading, named refusal codes, "Unknown" verification until an actual
  verify result). Native side `desktop/src-tauri/src/science_runs.rs`:
  - `list_runs` walks exactly two fixed levels (`<root>/<task>/<run>/receipt.json`),
    canonicalizes candidates, reports symlink escapes as `SCIENCE_PATH_ESCAPE`;
  - `read_run(root, task, run)` reads only the fixed allowlist `manifest.json`,
    `receipt.json`, `events.jsonl` — no caller-supplied filename;
  - `run_science_cli` spawns an argv array (never a shell string) whose argv[0] is
    `science` and whose verb is limited to `verify <absolute run>` and
    `problems list`; `run`, `init`, `pack`, `paper`, `import-robin`,
    `problems board`, `problems sign` are refused before spawn;
  - `read_evidence` reads a fixed five-filename allowlist inside `<run>/evidence/`
    with named `absent` / `malformed` / `escaped` rows;
  - caps: `MAX_EVENTS 50_000`, `MAX_EVENT_LINE_BYTES 1 MiB`,
    `MAX_EVIDENCE_BYTES 8 MiB`, `MAX_ARGV_ELEMENTS 16`, `MAX_ARGV_BYTES 128 KiB`.
  Decision record: `docs/release/desktop-science-inspector-m37.md`.
- Note the manifest's `science` detection looks for the standalone `dirgha-science`
  command, while the in-repo kit exposes `science-kit` / `python -m science_kit.cli`
  and the `dirgha science` launcher — so `dirgha modules` can report Science missing
  even when the in-repo kit is usable (see §4, R7).

#### Dirgha Witness (Hetu) — separate; anchor contract only in this repo

**Manifest status:** `separate`, version `null`, source install from
`github.com/Dirgha-AI/Hetu`, detect `none`, commands `["dirgha evidence"]`.

In-repo integration is contract-level only:

- `src/receipts/chain.ts` — `AnchorHook` callback for Dirgha Witness anchors (e.g.
  publish a checkpoint root); `docs/receipts.md` documents the
  `"anchor": { "scheme": "witness", ... }` shape and `verifyLedger`.
- `src/identity/adapters.ts` — notes that Guard (Lokahi) and Witness (Hetu) can wrap
  their Ed25519 PEM/seed keys via `toIdentity`/`fromIdentity`; verification stays
  offline and trust moves to the shared TrustStore.
- No code dependency; `dirgha modules` reports Witness as `unknown` (detect `none`).

#### Dirgha Mail (Machine Mail / MIMP) — separate; contract only in this repo

**Manifest status:** `separate`, version `null`, install from
`github.com/Dirgha-AI/machine-mail` (`postboxd`; `python -m postboxd.cli`), detect
command `postbox`, no commands.

In-repo integration is contract-level only:

- Guard adapter contract: `docs/GUARD.md` — `createGuardAdapter({ module: "machine-mail", translate, guard })`
  mapping send/read/delete intents to `tool: "mail_*"`,
  `action: "network" | "read" | "delete"`, masked headers/body; wiring lives in the
  Mail module. Exercised by the adapter contract test in
  `src/safety/guard/__tests__/guard.test.ts`.
- Approvals: `docs/APPROVALS.md` defines canonical `mail_send` kind and
  `mailSendApprovalInput`; `src/approvals/adapters.ts` binds the `mail` surface to
  the shared queue.
- Identity: `src/identity/adapters.ts` notes Mail's DID/key record uses
  secp256k1/P-256 encodings that are not coerced to Ed25519.

#### Dirgha Health (Sancho) — separate; contract only in this repo

**Manifest status:** `separate`, version `null`, install from
`github.com/Dirgha-AI/sancho` (docker compose or PWA build), detect `none`, no
commands.

In-repo integration is contract-level only:

- Guard adapter contract: `docs/GUARD.md` — `createGuardAdapter({ module: "sancho", ... })`
  translating safety-screen/approval intents to `tool: "sancho_safety"` with masked
  patient fields and module-specific deny-wins rules; wiring lives in Sancho.
- Approvals: `docs/APPROVALS.md` (`sancho` surface, `sanchoTwoStepApprovalInput`,
  step-up required by default); `src/approvals/adapters.ts`.
- Design note: `docs/DESIGN.md` (Health/Sancho adapter).

### 1.5 In-repo integration surfaces not listed as manifest modules

#### Integrations gateway (`packages/integrations`)

Not an entry in `modules.manifest.json`; it is a zero-dependency package/gateway in
this repository, exposed through the `dirgha integrations` subcommand.

- Package: `packages/integrations/` — `packages/integrations/src/gateway.mjs`,
  `packages/integrations/src/vault.mjs`, `packages/integrations/src/policy.mjs`,
  `packages/integrations/src/approvals.mjs`, `packages/integrations/src/audit.mjs`,
  `packages/integrations/src/catalog.mjs`, `packages/integrations/src/store.mjs`,
  `packages/integrations/src/runtime.mjs`, `packages/integrations/src/mcp.mjs`,
  `packages/integrations/src/server.mjs`, `packages/integrations/src/cli.mjs`;
  catalog `packages/integrations/catalog/providers.json`;
  `packages/integrations/docs/DESIGN.md`,
  `packages/integrations/docs/DISCOVERY.md`,
  `packages/integrations/docs/catalog-matrix.md`. README records
  status **v0.2** with 19 providers / 86 tools (repo claim).
- Behaviour: credentials encrypted at rest (AES-256-GCM, operator-held key) and
  injected server-side; reads run, writes need a recorded approval, spend needs
  approval plus a per-connection mandate cap; every allow/deny joins a hash-chained
  audit log; MCP stdio meta-tools for on-demand discovery.
- Dirgha wiring: `src/cli/subcommands/integrations.ts` — discovery commands
  (`providers`, `search`, `schemas`) need no vault key; stateful commands
  (`connect`, `execute`, `serve`, `mcp`, `audit`) require `DIRGHA_INTEGRATIONS_KEY`,
  use the repo's SSRF-safe `safeFetch` (redirects returned, never followed) and
  default data to `~/.dirgha/integrations/store.json` (override
  `DIRGHA_INTEGRATIONS_DATA`). `DIRGHA_INTEGRATIONS_TOKEN` is the gateway bearer
  token; `DIRGHA_INTEGRATION_SECRET` supplies a connection secret.
- Optional: runs only when the command is invoked; no background process is started
  by the core CLI.

#### Control plane (`packages/control-plane`)

Separate Node service (`packages/control-plane/src/server.ts`) that hosts Avatars
routes, Spend wiring, Billing routes and Scan-evidence ingest; registered in
`packages/control-plane/src/routes.ts`. It is not started by the CLI; the desktop
sidecar (`app_server/`) is a different process (the Python app-server). See
`packages/control-plane/README.md`.

#### Stack profiles (`profiles/`, `src/stack/`)

- `profiles/modules.json` — pinned module registry (Lokahi 1.3.3 digest, Arniko
  0.3.0 with `arniko-release-unassigned` signature ref).
- `profiles/solo.stack.json` and `src/stack/presets.ts` — stack-layer presets;
  `solo` is an alias for `developer`; stricter profiles pin Lokahi and set Arniko to
  `^0.3.0` for team/enterprise/robotics (with `controlPlane.requiredForEnforcement`
  true for enforce profiles). `dirgha doctor --strict` checks a stack manifest when
  present (`src/cli/subcommands/doctor.ts`).

---

## 2. Optional vs always-on matrix

### 2.1 Profiles — exact code presets

`src/safety/modules-config.ts` `PROFILE_PRESETS` (source of truth; README lines 63–71
is the human summary):

| Profile | Lokahi `mode` | Lokahi manifest | Arniko `enabled` | `onPreCommit` | `onAgentOutput` | Ahimsa | GPU market | Notes |
|---|---|---|---|---|---|---|---|---|
| `developer` *(default)* | `off` | none | `false` | `false` | `false` | `false` | enabled (providers `runpod`, `vast`, `spheron`, `akash`) | Lokahi gate off, but `DefaultPermissionEngine` approvals still run for writes/shell |
| `safe-dev` | `advisory` | none | `false` | `false` | `false` | `false` | enabled | Evaluates and logs `[lokahi:advisory] would deny ...`, never blocks |
| `team` | `enforce` | none unless configured | `true` | `true` | `false` | `false` | enabled | Pre-commit secret scan on git commit/push |
| `enterprise` | `enforce` | none unless configured | `true` | `true` | `true` | `true` | enabled | Write guard (`onAgentOutput`) + pre-commit scan |
| `robotics` | `enforce` | none unless configured | `true` | `false` | `false` | `true` | enabled | README: Enforced + S2 human approval; S2 checks come from `enforce` + `DIRGHA_APPROVER_PUBLIC_KEYS` |

**Signed-manifest nuance (verified in code):** the `enterprise` preset does **not**
set `modules.lokahi.manifestPath` or `publicKeyPath`. Manifest signature verification
runs only when a manifest path is supplied (config, `DIRGHA_LOKAHI_MANIFEST` /
`DIRGHA_LOKAHI_PUBKEY`, `--lokahi` flags do not set it, or an org lock's
`manifestPath`/`publicKeyPath`). Without a manifest path, `enforce` still runs the
WASM gate and policy rules, but no signed boundary manifest is checked. README's
"Enforced + signed manifests" therefore describes the intended enterprise
deployment (manifest supplied, typically via org lock), not the bare preset.

**Org lock** (`/etc/dirgha/policy.json` or `DIRGHA_ORG_POLICY`):

- Active lock raises `modules.lokahi.mode` to at least `minLokahiMode` (default
  `enforce`), sets `modules.lokahi.locked = true`, applies `manifestPath` /
  `publicKeyPath` if not already set, sets `modules.arniko.enabled = true` and
  `locked = true` when `requireArniko`, applies `allowedJurisdictions` and
  `maxGpuBudgetUsd` to the GPU market.
- `--no-lokahi` is an error when the lock's floor is `advisory`/`enforce`;
  `--no-arniko` is an error when `requireArniko`. Callers print the error and exit 1
  (`src/cli/main.ts` lines 590–607, `src/cli/subcommands/scan.ts` lines 72–80).
- If `DIRGHA_ORG_POLICY` points at a missing or malformed file, the lock is treated
  as `locked: true, minLokahiMode: "enforce"` with org name
  `missing-org-policy-fail-closed` / `malformed-org-policy-fail-closed`.
- **Schema caveat:** `loadOrgPolicyLock` reads top-level keys `orgName`, `locked`,
  `minLokahiMode`, `requireArniko`, `manifestPath`, `publicKeyPath`,
  `allowedJurisdictions`, `maxGpuBudgetUsd`. The example in
  `docs/ENTERPRISE_STACK.md` §3 uses nested `lokahi`/`arniko` objects; those nested
  keys are not read by the loader today (the lock still enforces at least
  `minLokahiMode: enforce`, but nested `manifestPath`/`requireArniko` would be
  ignored). See §4, R3.

### 2.2 Capability matrix

| Module / capability | Default state | How to enable | How to disable | What happens when absent / inactive | Enforced in code / config |
|---|---|---|---|---|---|
| Core CLI, agent loop, tool executor, default permission engine | **always on** | n/a | n/a | n/a | `bin/dirgha.mjs`, `src/cli/main.ts`, `src/tools/exec.ts`, `src/tools/permission.ts` |
| Guard WASM gate (Lokahi) | **off** in `developer` | `--profile safe-dev\|team\|enterprise\|robotics`, `--lokahi`, `--lokahi=enforce\|advisory\|off`, `--lokahi-mode=`, `DIRGHA_LOKAHI_MODE`, config `modules.lokahi.mode` | `--no-lokahi` (unless org-locked), config `mode: "off"` | off: WASM not loaded/invoked; advisory: logs would-deny and falls back to default decision; enforce: missing/malformed/throwing WASM → deny `lokahi_gate_unavailable` (fail closed) | `src/safety/modules-config.ts`, `src/safety/lokahi-runtime.ts`, `src/safety/policy.ts`; docs `docs/safety.md` |
| Guard signed manifest policy | **off** (no manifest path) | `modules.lokahi.manifestPath` + optional `publicKeyPath`; env `DIRGHA_LOKAHI_MANIFEST`, `DIRGHA_LOKAHI_PUBKEY`; org lock `manifestPath`/`publicKeyPath` | unset manifest path | With `manifestPath` set: missing → `lokahi_manifest_missing`, malformed → `lokahi_manifest_malformed`, unsigned → `unsigned_manifest`, invalid signature → `invalid_manifest_signature`, expired → `expired_manifest`, tool not listed → `tool_not_in_manifest`, arg violation → constraint error; in `advisory` logged, in `enforce` denied | `src/safety/lokahi-runtime.ts` `checkLokahiManifestToolPolicy`; `src/safety/lokahi-crypto.ts`; `src/safety/lokahi-conformance.ts` |
| Guard canonical surface (`dirgha guard`) + decision log | command opt-in; log opt-in per call (`--log`) | `dirgha guard check\|explain\|verify-log`; `--log=<file>`; `DIRGHA_GUARD_LOG` | omit `--log`; unset env | No log written unless configured; log/audit write failure on allow/ask → deny `guard.audit_unavailable`; unsigned hash chain (pin head/count to detect tail truncation) | `src/safety/guard/*`, `src/cli/subcommands/guard.ts`, `src/safety/decision-audit.ts`, `docs/GUARD.md` |
| SDK `DirghaGate` / `DirghaStreamGuard` | **off** (library not imported by CLI) | import from `src/sdk` and construct (`mode` defaults to `strict`; `developer` allows all) | stop importing / set `mode: "developer"` | No effect if not used; pure in-process JS (no WASM/network) | `src/sdk/gate.ts`, `src/sdk/stream-guard.ts`, `src/sdk/middleware/*` |
| Gateway `dirgha gateway` | **opt-in surface** (not started automatically) | run `dirgha gateway` / `dirgha proxy` (default `127.0.0.1:8080`; requires built `dist`) | stop the process | `dist` missing → exit with build instruction; once running, every intercepted tool call is gated (WASM + policy + signed audit ledger), independent of profile | `bin/dirgha.mjs` lines 412–491, `src/gateway/server.ts`, `src/gateway/interceptor.ts`, `src/gateway/streaming.ts`, `src/gateway/upstream-proxy.ts` |
| Approvals / S2 tickets | **on** for approval-required tool actions in core | `dirgha approvals ...`, `dirgha policy approve --tool=... --ttl=45`; approver keys via `DIRGHA_APPROVER_PUBLIC_KEYS` | n/a (core approval flow) | S2 action without valid approver signature in enforce → deny `RULE-18-S2-HARDWARE-GATE`; expired 45 s wait → `DenyTimeout` | `src/approvals/`, `docs/APPROVALS.md`, `crates/lokahi-gate/src/lib.rs`, `src/safety/lokahi-conformance.ts` |
| Scan runtime hooks (`arniko.enabled` + hooks) | **off** (`developer`, `safe-dev`) | `--profile team\|enterprise\|robotics`, `--arniko`, `DIRGHA_ARNIKO=1`, config `modules.arniko.{enabled,onPreCommit,onAgentOutput}` | `--no-arniko` (unless org-locked), config `enabled: false` | `checkArnikoToolGuard` returns allowed immediately; no scan, no blocking | `src/security/arniko-hooks.ts`, `src/safety/lokahi-runtime.ts` `checkCall` |
| `dirgha scan` CLI (local engine) | **command opt-in** (always available) | `dirgha scan [path] --builtin --sarif` / `--json` / `--scanners=...` / `--profile local` | do not run it | Missing external binaries → `skipped_cli_missing`, zero findings, never clean; no scanner completed → exit 2; malformed output → `error`; `--profile service` refused locally | `src/cli/subcommands/scan.ts`, `src/modules/arniko/local-scan.ts`, `src/modules/arniko/scan-profile.ts`, `src/security/builtin-secret-scanner.ts` |
| Arniko full scanner (separate repo) | **absent by default** | install from `github.com/Dirgha-AI/arniko` (`arniko` on PATH) | uninstall | `dirgha modules` reports `scan` missing (detect command `arniko`); nothing auto-installs or starts it | `modules.manifest.json`, `src/cli/subcommands/modules.ts` |
| Savvy MCP / computer use | **off** (default) | `dirgha savvy enable` or desktop Settings Savvy toggle → `savvy.enabled: true` in `~/.dirgha/config.json`; install `dirgha-savvy` separately or set `SAVVY_BIN` / `DIRGHA_SAVVY_URL` | `dirgha savvy disable` or toggle off; `--clean` forces off | Disabled: no detection, no injection, no spawn; enabled + binary missing: warning, no injection, no crash, status hint `pip install dirgha-savvy`; `dirgha computer` unavailable client fails closed `engine_unavailable`; desktop says enabled but not installed and never installs | `src/mcp/savvy-mcp.ts`, `src/cli/main.ts` lazyLoadMcp, `src/cli/subcommands/savvy.ts`, `src/cli/subcommands/computer.ts`, `src/savvy/bridge.ts`, `app_server/savvy.py`, `app_server/server.py` lines 579–587, `desktop/src/features/settings/SavvySettings.tsx`, `src/cli/config.ts` |
| Local Spend Authority (`dirgha spend`, `src/spend`) | **command/control-plane opt-in** | `dirgha spend ...`; pass `--apply` to persist mutations; control plane opens ledger per workspace | stop using; dry-run never writes | Dry-run default never creates/modifies files; zero/missing caps fail closed; no payment rails/custody | `src/cli/subcommands/spend.ts`, `src/spend/`, `packages/control-plane/src/spend/service.ts` |
| Control-plane billing | **opt-in in control plane** | configure billing provider credentials; enable routes | leave credentials unset | Provider calls never run without credentials → clean `503`; mock provider is test-only | `packages/control-plane/src/billing/routes.ts`, `config.ts`, `provider.ts`, `mock-provider.ts`, `docs/compatibility/README.md` |
| Abundance (separate payment rail) | **absent by default** | install from `github.com/Dirgha-AI/abundance` (`abundance` CLI) and wire the module host/backend | uninstall | `dirgha modules` reports `pay` missing (detect command `abundance`); adapter only evaluates mandates, never holds funds or executes payments | `modules.manifest.json`, `src/modules/abundance/index.ts` |
| Science (`packages/science-kit` + `dirgha science` + desktop inspector) | **command/view opt-in** | `dirgha science <verb>` (spawns Python kit); desktop Science panel user picks a runs folder | do not run / no folder picked | Missing kit → stderr `science-kit package not found ...`, exit 1; desktop empty state; `run_science_cli` refuses non-allowlisted verbs; absent standalone `dirgha-science` → `dirgha modules` reports missing | `src/cli/subcommands/science.ts`, `packages/science-kit/`, `desktop/src/features/science/`, `desktop/src-tauri/src/science_runs.rs` |
| Lab (`dirgha lab`, `packages/lab-*`) | **built-in launcher; command opt-in** | `npm run build:lab-sdk` once, then `dirgha lab ...` | do not run | SDK not built → stderr `Dirgha Lab SDK is not built. Run \`npm run build:lab-sdk\`...`, exit 1; physical execution opt-in, approval-gated, fail-closed | `src/cli/subcommands/lab.ts`, `packages/lab-sdk/`, `src/modules/lab/index.ts`, `README.md` Dirgha Lab section |
| Avatars | **built-in** (control-plane routes; local CLI store) | control plane running + API; `dirgha avatar ...` | n/a (feature) | Local CLI store `~/.dirgha/avatars.json`; control-plane seeds defaults on first read of an empty workspace | `packages/control-plane/src/avatars/`, `src/cli/subcommands/avatar.ts`, `docs/architecture/AVATARS.md` |
| Receipts / evidence verify | **built-in** | `dirgha receipt verify --in ...`, `dirgha evidence export\|verify\|path` | n/a | Always available offline; automatic capture in CLI agent loop only when `DIRGHA_GOVERNED_MODULES=1` host is active | `src/receipts/`, `src/evidence/`, `src/cli/subcommands/{evidence,receipt}.ts`, `src/cli/main.ts` `queueEvidenceCapture` |
| Governed module host (`DIRGHA_GOVERNED_MODULES=1`) | **off** (returns `null`) | set `DIRGHA_GOVERNED_MODULES=1` + 5 required env vars; optional `DIRGHA_LAB_MODULE=1` | unset env | Not configured → host `null`, no automatic evidence capture; configured but invalid/unreachable → throws, never falls back to ungoverned tools | `src/modules/runtime.ts`, `src/modules/host.ts`, `src/modules/lokahi/index.ts`, `src/modules/lab/index.ts` |
| Integrations gateway (`dirgha integrations`, `packages/integrations`) | **command opt-in** | `dirgha integrations providers\|search\|schemas` (no key); stateful commands need `DIRGHA_INTEGRATIONS_KEY` | do not run / stop server | No background process; missing key on stateful commands errors; vault/policy fail closed | `src/cli/subcommands/integrations.ts`, `packages/integrations/` |
| Witness / Mail / Health (separate showcases) | **absent by default** | install each from its repository | uninstall | No auto-install/start; `dirgha modules` reports `unknown` or missing; in-repo only adapter contracts and anchor hooks | `modules.manifest.json`, `docs/GUARD.md`, `docs/APPROVALS.md`, `src/receipts/chain.ts`, `src/approvals/adapters.ts`, `src/identity/adapters.ts` |

### 2.3 Fail-open vs fail-closed by profile (summary)

| Profile | Guard gate failure | Guard would-deny | Scan hook failure/missing | Savvy absent | Org-lock bypass attempt |
|---|---|---|---|---|---|
| `developer` | not invoked (gate off) | n/a | hooks off (no scan) | disabled; explicit `dirgha computer` fails closed `engine_unavailable` | error only if a lock is active |
| `safe-dev` | WASM unavailable → would-deny logged; default decision returned (fail-open) | logged, not blocked | hooks off | same | error if lock active |
| `team` | WASM unavailable → deny `lokahi_gate_unavailable` (fail-closed) | denied | `onPreCommit`: built-in scan runs; `onAgentOutput` off | same | error / lock enforced |
| `enterprise` | deny (fail-closed); manifest error also denies | denied | `onPreCommit` + `onAgentOutput` block on severity `error` | same | error / lock enforced |
| `robotics` | deny (fail-closed); S2 requires valid Ed25519 approver signature or `DenyTimeout` | denied | hooks enabled but `onPreCommit`/`onAgentOutput` both false (no hook block) | same | error / lock enforced |

Notes:

- "Fail-closed" for Guard means the runtime permission engine refuses the call; the
  core CLI still runs. "Fail-open" for `advisory` means it logs and falls back to
  `DefaultPermissionEngine` (which still applies normal approval rules).
- Explicit `dirgha scan` is not governed by the profile's `arniko.enabled`: it runs
  because the user invoked it, and reports missing scanners honestly (exit 2 if none
  completed).
- Savvy absence never blocks core startup or any non-Savvy tool; only Savvy surfaces
  (`dirgha computer`, `savvy_*` MCP tools, desktop computer panel) report unavailable.

### 2.4 Exact config keys, flags, env vars, and precedence

**Config file `~/.dirgha/config.json`** (schema types in `src/cli/config.ts`):

```jsonc
{
  "profile": "developer",                  // developer | safe-dev | team | enterprise | robotics
  "modules": {
    "lokahi": {
      "mode": "off",                       // off | advisory | enforce
      "manifestPath": "/path/to/signed-lokahi-manifest.json", // optional
      "publicKeyPath": "/path/to/public.pem",                 // optional
      "engine": "wasm",                    // wasm | gateway
      "gatewayUrl": "https://..."          // optional when engine === gateway
    },
    "arniko": {
      "enabled": false,
      "onPreCommit": false,
      "onAgentOutput": false,
      "scanners": ["dirgha-builtin-secrets", "gitleaks", "semgrep", "trivy"] // optional subset
    },
    "ahimsa": { "enabled": false, "manifestPath": "..." },
    "gpuMarket": { "enabled": true, "budgetUsd": 0, "allowedJurisdictions": ["IN", "EU", "US"] }
  },
  "savvy": { "enabled": false }            // user config only; lazy MCP loader reads this file directly
}
```

`DEFAULT_CONFIG` is `profile: "developer"`, `modules: structuredClone(DEFAULT_MODULES_CONFIG)`
(the `developer` preset), `savvy: { enabled: false }` (`src/cli/config.ts`).
Project config `modules` merge into user config field-by-field; project
`mcpServers`/`hooks` are stripped unless trusted; `--clean` forces
`savvy.enabled = false` and disables hooks/MCP/skills.

**CLI flags** (`src/safety/modules-config.ts`, `src/cli/main.ts`,
`src/cli/subcommands/*`):

- `--profile <developer|safe-dev|team|enterprise|robotics>` (also `solo` alias only
  in `dirgha stack up` via `src/stack/presets.ts`)
- `--lokahi` (boolean → `enforce`; string → `off|advisory|enforce`),
  `--lokahi-mode=<off|advisory|enforce>`, `--no-lokahi`
- `--arniko`, `--no-arniko`, `--no-gpu`
- `dirgha scan ... --builtin --sarif --json --scanners=... --profile=local|service`
- `dirgha savvy status|enable|disable`
- `dirgha modules [list|show <id>] [--json]` / `dirgha --modules`
- `dirgha policy ...` / `dirgha lokahi ...`; `dirgha guard check|explain|verify-log`

**Environment variables:**

- Profile/module overrides: `DIRGHA_PROFILE`, `DIRGHA_LOKAHI_MODE`,
  `DIRGHA_LOKAHI_MANIFEST`, `DIRGHA_LOKAHI_PUBKEY`, `DIRGHA_ARNIKO`,
  `DIRGHA_GPU_MARKET`
- Org lock: `DIRGHA_ORG_POLICY` (default candidate `/etc/dirgha/policy.json`)
- Guard/audit: `DIRGHA_GUARD_LOG`, `DIRGHA_APPROVER_PUBLIC_KEYS`
- Governed module host: `DIRGHA_GOVERNED_MODULES=1`, `DIRGHA_LOKAHI_URL`,
  `DIRGHA_LOKAHI_TOKEN`, `DIRGHA_LOKAHI_ARTIFACT_DIGEST`,
  `DIRGHA_LOKAHI_SIGNATURE_REF`, `DIRGHA_POLICY_DIGEST`, optional
  `DIRGHA_LAB_MODULE=1`, plus `DIRGHA_POLICY_PACK`, `DIRGHA_JURISDICTION`,
  `DIRGHA_DATA_CLASS`, `DIRGHA_PRINCIPAL_ID`, `DIRGHA_ACTION_EFFECT`,
  `DIRGHA_REVERSIBILITY`, `DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR`, `DIRGHA_CURRENCY`,
  `DIRGHA_SPEND_WINDOW`
- Savvy: `SAVVY_BIN`, `DIRGHA_SAVVY_URL`
- Integrations: `DIRGHA_INTEGRATIONS_KEY`, `DIRGHA_INTEGRATIONS_TOKEN`,
  `DIRGHA_INTEGRATIONS_DATA`, `DIRGHA_INTEGRATION_SECRET`
- Science: `SCIENCE_KIT_PYTHON`

**Org policy lock file** `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) — keys
read by `loadOrgPolicyLock`: `orgName`, `locked`, `minLokahiMode`, `requireArniko`,
`manifestPath`, `publicKeyPath`, `allowedJurisdictions`, `maxGpuBudgetUsd`.

**Precedence** (`resolveModulesConfig`): profile preset → user/project config →
environment variables → CLI flags → org policy lock (a floor; explicit disable
conflicts become `errors` and callers exit 1). `profile` resolution order is
`--profile` flag → `DIRGHA_PROFILE` env → config `profile` → `developer`.

---

## 3. Performance impact analysis

### 3.1 What is in the hot path vs out of band

| Component | Where it runs | When active | Per-call work (hot path?) | Cost when off/absent |
|---|---|---|---|---|
| Default permission engine | `src/tools/permission.ts`, called from `createRuntimePermissionEngine` | always | `DefaultPermissionEngine.check(req)` on every tool call | baseline, always paid |
| Arniko hook check | `src/safety/lokahi-runtime.ts` `checkCall` → `src/security/arniko-hooks.ts` | every tool call, but returns immediately when `arniko.enabled` false | when enabled: `onAgentOutput` scans write payload text; `onPreCommit` synchronously walks/scans the workspace (max 2000 files, 512 KiB/file, ignored dirs) on `git commit`/`git push` tool calls | one boolean check when disabled |
| Guard WASM gate | `src/safety/policy.ts` `evaluateLokahiGateSync` | `advisory`/`enforce` only (not `off`) | WASM instance cached per process; per call: `TextEncoder` payload, `lokahi_alloc`, copy into linear memory, `lokahi_c_abi_evaluate_utf8`, `lokahi_free`; missing/unavailable fails closed | not loaded/invoked in `off` |
| Guard manifest policy | `src/safety/lokahi-runtime.ts` `checkLokahiManifestToolPolicy` | `advisory`/`enforce` when `manifestPath` set | **synchronous `existsSync` + `readFileSync` + `JSON.parse` + Ed25519 verify on every tool call (no cache)** | not run when no manifest path |
| Policy rules | `src/safety/policy.ts` `PolicyEngine.evaluate` + `src/safety/permission-rules.ts` | `advisory`/`enforce` (and rule loading at engine construction for all modes) | rule evaluation per call; rule set loaded once at engine construction | `policyEngine` and rules are constructed even in `off`, but `off` returns `defaultEngine.check(req)` before using it |
| Decision audit | `src/safety/decision-audit.ts`, `src/tools/exec.ts` | every tool execution in the executor | append-only JSONL entry with `latencyMs` to `~/.dirgha/audit/events.jsonl`; `recordFailClosed` makes allow/ask fail closed if append fails | always paid by executor |
| SDK `DirghaGate` | `src/sdk/gate.ts` | only when an integrator constructs it | SHA-256 action digest, `JSON.stringify(args).toLowerCase()` forbidden-pattern scan, optional approval callback; `developer` returns after digest | zero if not imported |
| SDK `DirghaStreamGuard` | `src/sdk/stream-guard.ts` | only when used | `inspectChunk` calls `gate.evaluate` for each streaming chunk once `current.name` is known (can be multiple evaluations per streamed tool call); pure JS | zero if not imported |
| Gateway interception | `src/gateway/interceptor.ts` | when `dirgha gateway` is running | per intercepted tool call: classify → WASM gate → policy engine → `logActivity` signed workspace audit ledger append (docs/safety.md: each append re-verifies the complete chain and every signature under a workspace lock); streaming buffers tool-call blocks before evaluation | zero when gateway not running |
| Guard decision log (`src/safety/guard/decision-log.ts`) | `dirgha guard --log`, adapters `enforce()` | opt-in | append chained record + `permission_decision` audit entry; log/audit failure fails closed | zero unless configured |
| Scan (`dirgha scan` local engine) | `src/modules/arniko/local-scan.ts` | explicit command only | built-in scanner: synchronous directory walk, capped 2000 files / 512 KiB each; external scanners: `execFile` per binary, 60 s timeout, 10 MiB buffer, plus `--version` probe | zero in normal agent loop unless hooks enabled |
| Savvy | `src/mcp/savvy-mcp.ts`, `src/cli/main.ts` lazy loader | enabled + installed | on first tool lookup: read `~/.dirgha/config.json`, detect `savvy`, spawn `savvy mcp` stdio server (120 s per-request timeout) | disabled: one config read on first tool lookup; no detection, no PATH scan, no spawn |
| Avatars / relays | `packages/control-plane/` | control plane running + API use | durable runner and SQLite work in the control-plane process, not in CLI tool-call path | zero when control plane not run |
| Science / Lab | launchers / desktop inspector | explicit command or user-picked folder | Python process spawn (science) or built SDK import (lab); desktop reads fixed files only when folder picked | zero in normal agent loop |
| Integrations gateway | `packages/integrations/` | explicit `dirgha integrations` command/server | separate process/command; no CLI startup cost | zero unless invoked |
| Receipts capture | `src/cli/main.ts` `queueEvidenceCapture` | only when `DIRGHA_GOVERNED_MODULES=1` host active | async ledger append after `tool_exec_end`, flushed at shutdown | zero otherwise; verifier commands are one-shot |

Key observations (all code-verified, not measured):

1. **Developer profile is not literally "zero governance":** it still pays
   `DefaultPermissionEngine` + decision-audit JSONL per tool call, and
   `createRuntimePermissionEngine` still loads permission rules/policy engine at
   construction. It does skip WASM, manifest verification, and Arniko hooks.
2. **Two hidden per-call costs when enforced:** (a) manifest file read + Ed25519
   verification on every tool call when `manifestPath` is configured; (b) `onPreCommit`
   performs a synchronous workspace walk inside the `git commit`/`git push` tool call
   (bounded by 2000 files / 512 KiB per file). Neither has a committed latency
   measurement.
3. **Gateway audit append is O(ledger size) by design:** `docs/safety.md` states each
   append re-verifies the complete chain and every signature under a workspace lock.
   `src/gateway/audit/audit-ledger.ts` appends via `appendActivityLocked` under
   `withWorkspaceAuditLock`. Gateway latency will therefore grow with ledger length;
   no benchmark exists.
4. **`DirghaStreamGuard` may evaluate more than once per streamed tool call** because
   it evaluates on every chunk once the tool name is known, even before arguments are
   complete.

### 3.2 Measured vs unmeasured

**Measured in this repository (dated, with caveats):**

| Metric | Value | Source / date / caveats |
|---|---|---|
| Desktop memory, idle | **~471 MB** total (WebKitWebProcess 188 MB, dirgha-desktop 148 MB, sidecar 86 MB, WebKitNetworkProcess 49 MB) | `desktop/evidence/perf/README.md`, Linux machine-mail host, 21 Dec 2026, single session, PSS with labelled VmRSS fallback |
| Desktop memory, active model session | **~520–576 MB** total (WebKitWebProcess 225–248 MB, dirgha-desktop 150–167 MB, sidecar 105–112 MB, network 39–49 MB) | same file/date; single-session, not a statistical baseline |
| Desktop idle CPU | **~0 %** | same file ("memory-bound, not CPU-bound") |
| Desktop memory budgets | idle ≤ 250 MB, active ≤ 350 MB — **targets, not met**; CI gate "intended, not yet wired" | `desktop/evidence/perf/README.md`; harness `desktop/scripts/measure-memory.mjs` |
| Desktop shell ready (headless Chromium, `vite preview`) | **854 ms** median over 5 runs (min 781.9, max 1084.6) | `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md`, Win10 i5-4200U; caveats: not native Tauri, Chromium startup excluded, unpinned host |
| Desktop Chromium working set | **296.7 MB** median (5 runs) | same benchmark; working set, not PSS |
| Desktop bundle (total gz) | **1.48 MB** | same benchmark (from bundle budget, not re-measured) |
| CLI startup baseline | **0.33 s** median (runs 0.35, 0.27, 0.28, 0.37, 0.33) | `docs/validation/efficiency-baseline.json`, Linux EPYC 9354P 2 vCPU, 2026-12-19; host-dependent |
| CLI RSS baseline | **47,616 KB** (runs 47,616 / 47,616 / 47,616 / 47,444 / 47,360) | same file/date/host |
| Sidecar startup | **no successful measurement** (0 ok / 1 failed; process exited before initialize) | `desktop/evidence/sidecar-start/sidecar-start-2026-12-20T12-04-22-791Z.md` — record as unmeasured, not as a number |

**Not measured in this repository (verified 21 Dec 2026):**

- **No formal Guard-decision-latency benchmark exists yet.** Searched `docs/`,
  `bench/`, `desktop/evidence/`, `scripts/`, `src/safety/guard/` and `src/safety/`
  for latency/benchmark artifacts: none exist. `docs/product/03-BENCHMARKS-EVALS-AND-ENGINEERING.md`
  lists "policy decision latency" as **unmeasured** (§2.4 and §3 scorecard).
  The only numeric Guard budget in the repo is a **declared contract budget** in
  `src/modules/lokahi/index.ts` (`maxRssMb: 512`, `startupBudgetMs: 5000`,
  `decisionBudgetP95Ms: 50`) — a declared module budget, not a measurement of the
  in-process WASM call, native host, or gateway. `crates/lokahi-gate/src/lib.rs`
  defines `AHIMSA_TIMEOUT_MS = 45_000` (policy timeout, not latency).
- **No Scan-duration benchmark exists yet.** `local-scan.ts` records
  `durationMs: null` for every scanner entry and has no timing harness; no committed
  scan timing artifact was found in `docs/`, `bench/`, `desktop/evidence/`, or
  `scripts/`.
- **No Savvy enable/disable overhead measurement** (spawn time, first-tool-lookup
  delta, memory delta) exists.
- **No memory delta with modules enabled vs disabled** exists: the perf baseline is
  a single `developer`-profile session; no `team`/`enterprise`/`robotics`/Savvy-on
  comparison was run.
- **No SDK gate overhead benchmark** (`DirghaGate.evaluate`, `DirghaStreamGuard.inspectChunk`)
  exists.
- **No Control Plane latency or RSS evidence** was found in this worktree. The
  desktop perf baseline measures the desktop WebKit processes, the Tauri shell, and
  the Python app-server sidecar — not `packages/control-plane` (a separate Node
  process). The `packages/control-plane/src/observability` and `docs/operations/SLO.md`
  define instrumentation and targets, but
  `docs/product/03-BENCHMARKS-EVALS-AND-ENGINEERING.md` records "no live SLO
  measurement".
- **Candidate figures not found:** the parent brief suggested possibly citing
  "receipt verify p50 0.15 ms warm", "ledger append p50 3.21 ms / p95 6.03 ms over
  200 appends", and "Control Plane 419 ms healthy / 112 MB idle". A fixed-string
  search across `docs/`, `desktop/evidence/`, `bench/`, `packages/control-plane/`,
  `src/`, `scripts/` and `README.md` found **no committed artifact** for any of
  those numbers in this worktree;
  `docs/product/03-BENCHMARKS-EVALS-AND-ENGINEERING.md` explicitly marks receipt verify
  throughput, ledger append latency and policy decision latency as **unmeasured**;
  its 2.3 targets are verify p95 ≤ 50 ms and ≥ 200 receipts/s on a reference host
  (targets, not measurements). Do not publish those figures until a dated artifact
  is committed.

### 3.3 Proposed benchmark lane (how to measure each)

Conventions to follow (`bench/README.md`, `docs/validation/EFFICIENCY.md`): record
the exact command next to each number; warm = median of sequential runs in one OS
session; report the full sample list, p50/p95/p99 (nearest-rank) and n; a budget is
met only if p95 across runs meets it; keep raw samples; run heavy jobs on Linux or
a cloud sandbox, not the laptop (standing laptop policy). Every benchmark below is
**proposed**; no pass/fail threshold should be frozen until a dated baseline is
committed.

| ID | Question | Method / fixture | Metrics | Artifact | Pass criterion (proposed) |
|---|---|---|---|---|---|
| B1 | Guard WASM decision latency (in-process) | Microbench calling `evaluateLokahiGateSync` over a fixture set (benign shell, `rm -rf /`, base64 decode-to-shell, metadata URL, raw secret, S2 flag) × N (e.g. 1,000) warm, plus first-load cold (instantiate + first call). Compare `off` vs `advisory` vs `enforce` through `createRuntimePermissionEngine().checkCall` on the same fixtures. | cold ms; warm p50/p95/p99 ms; payload-size sensitivity | `bench/guard-decision-bench.mjs` + dated JSON under `desktop/evidence/perf/` or `bench/results/` | record baseline; then gate at +10 % regression (align with `efficiency.mjs` bands) |
| B2 | Guard decision latency (native host) | Drive the native host's gate verb (`dirgha_gate_check` / `lokahi_verify_action` over stdio, per `docs/mcp-tools.md` and `docs/safety.md`) for S0/S1/S2 cases; measure ledger-size effect (1, 100, 1,000 entries) because Rust appends re-verify the chain under lock. | round-trip p50/p95/p99 ms by ledger size; ledger append ms | dated JSON + README note in `bench/` | record baseline; verify growth is documented |
| B3 | Guard manifest-verify overhead | Run `checkLokahiManifestToolPolicy` (with `manifestPath` + `publicKeyPath`) vs without manifest over N calls; measure file read + parse + Ed25519 per call. If significant, prototype mtime/size/digest cache and re-measure. | per-call p50/p95 ms; cache hit delta | microbench script + evidence | record baseline; decide cache by data |
| B4 | SDK gate overhead | Microbench `DirghaGate.evaluate` (modes `developer`, `strict` with allowlist, strict with approval handler) and `DirghaStreamGuard.inspectChunk` (1 chunk vs 20 chunks per tool call) over 10,000 calls; time `computeActionDigest` separately. | p50/p95 µs per evaluate; digest µs; chunks-per-call multiplier | `bench/sdk-gate-bench.mjs` + JSON | record baseline; document per-call cost |
| B5 | Scan builtin duration | Run `runArnikoScan({ targetDir, scanners: ["dirgha-builtin-secrets"] })` (and `dirgha scan --builtin --json`) on `src/modules/arniko/__tests__/fixtures/small-repo` plus synthetic repos of 10 / 100 / 1,000 files (near the 2,000-file cap, with and without a >512 KiB file). Also measure missing-binary path (gitleaks/semgrep/trivy absent) and, separately on a host where they are installed, external-scanner duration. Add `durationMs` capture to scanner results (currently `null`). | wall ms, filesScanned, findings, skipped/error counts | `bench/scan-bench.mjs` + dated JSON | record baseline; verify missing binaries cost ~nothing and exit 2 when none completed |
| B6 | Scan hook overhead in tool calls | Time `checkArnikoToolGuard` for `onAgentOutput` on 10 KB / 1 MB write payloads and `onPreCommit` on fixture repos; report added latency to a `git commit` tool call. | added p50/p95 ms | extension of B5 artifact | record baseline; if pre-commit scan is noticeable, move it out of the synchronous tool-call path |
| B7 | Savvy enable/disable overhead | With `savvy.enabled=false`: measure first-tool-lookup delta with/without a `~/.dirgha/config.json` present, and assert zero `savvy` child processes and no PATH scan. With enabled+installed: measure spawn→ready, per-call MCP latency, idle RSS delta. With enabled+missing: measure warning path. | first-tool-lookup delta ms; spawn→ready ms; RSS delta MB; child-process count (must be 0 when off) | `bench/savvy-overhead.mjs` + JSON; reuse `desktop/scripts/measure-memory.mjs` for RSS | off path must add no process and no detection; enabled baseline recorded |
| B8 | Memory delta, modules on vs off | Use `desktop/scripts/measure-memory.mjs --json --out ...` on a scripted desktop session matrix: `developer` baseline, `safe-dev`, `team`, `enterprise` (with manifest), `robotics`, plus `developer` + Savvy enabled. Also measure separate processes: `dirgha gateway` idle RSS + per-intercepted-tool-call latency (by audit-ledger size), and `packages/control-plane/src/server.ts` idle RSS + health/read latency. | PSS/RSS per process and total MB; gateway per-call p50/p95; control-plane p50/p95 + RSS | dated JSON under `desktop/evidence/perf/` + README update | record baseline; compare against idle ≤ 250 MB / active ≤ 350 MB targets (already stated as unmet in perf README) |
| B9 | Receipt / ledger / control-plane baseline (closes 03 gap) | Microbench `verifyReceipt` / `verifyLedger` warm and cold (receipts/s, verify p50/p95 ms); ledger append p50/p95 at 1/100/1,000/5,000 entries; control-plane `GET /api/health` + one workspace read p50/p95 + idle RSS. | verify p50/p95 ms, receipts/s; append p50/p95 ms; HTTP p50/p95 ms; RSS MB | `scripts/bench-receipts.mjs`, `scripts/bench-ledger.mjs`, `scripts/bench-policy.mjs`, `scripts/bench-control-plane.mjs` (per 03 §4.2 P1-2) | publish only with committed artifact; targets in 03 scorecard |
| B10 | Efficiency-gate extension | Add module-on/off rows to `scripts/efficiency.mjs` or a sibling gate: CLI startup/RSS with `--profile developer` vs `--profile team` vs Savvy on, using the same host block and warn/fail bands. | startup s, peak RSS KB | `docs/validation/efficiency-baseline.json` refresh via `node scripts/efficiency.mjs measure` | run on Linux/CI, not laptop |

Reporting rules for the lane: label every number with host, date, command, n, and
median/p95; state whether the WASM was warm; never compare native host vs
in-process vs SDK gate as one number; keep "declared budget" separate from
"measured"; and update `docs/product/03-BENCHMARKS-EVALS-AND-ENGINEERING.md` and this
document's §3.2 when artifacts land.

---

## 4. Optionality risks & recommendations

| ID | Risk | Evidence (repo) | Recommendation |
|---|---|---|---|
| R1 | "Policy off" read as "no governance / zero overhead" | `developer` preset sets `lokahi.mode: "off"`, but `src/safety/lokahi-runtime.ts` still runs `DefaultPermissionEngine` + policy-rule loading, and `src/tools/exec.ts` writes a decision-audit JSONL entry per tool call (`src/safety/decision-audit.ts`) | Keep the wording explicit: "Lokahi gate off; default approvals and decision audit remain" (as `docs/product/01-WHAT-DIRGHA-IS-NOW.md` already notes). Never claim zero overhead without a benchmark |
| R2 | Enterprise "signed manifests" is not automatic | `PROFILE_PRESETS.enterprise` sets `lokahi.mode: "enforce"` but no `manifestPath`/`publicKeyPath`; `checkLokahiManifestToolPolicy` runs only when `manifestPath` is set (`src/safety/lokahi-runtime.ts` lines 438–453) | Either have `dirgha policy status` warn when `enterprise`/`robotics` has no manifest configured, or state "enforced; signed manifest verification when manifestPath + publicKeyPath are supplied (org lock recommended)" everywhere the profile table is shown |
| R3 | Org-lock schema mismatch between docs and loader | `docs/ENTERPRISE_STACK.md` §3 example nests `lokahi`/`arniko`; `loadOrgPolicyLock` (`src/safety/modules-config.ts` lines 155–196) reads top-level `minLokahiMode`, `requireArniko`, `manifestPath`, `publicKeyPath`, `allowedJurisdictions`, `maxGpuBudgetUsd` | Publish one JSON schema (validate on load), accept the documented shape or fix the doc, and add a test that the documented example produces the intended lock (today it still enforces `enforce`, but nested `requireArniko`/`manifestPath` are ignored) |
| R4 | Fail-open vs fail-closed is easy to confuse across profiles | `advisory` logs and returns default decision (`lokahi-runtime.ts` lines 482–488); `enforce` denies (lines 489–494); hooks fail-open when disabled; Savvy fails closed only on Savvy surfaces; explicit `dirgha scan` exits 2 when no scanner ran | Keep the §2.3 matrix in user-facing docs; add a `dirgha policy status` line stating "gate: off/advisory/enforce; fail mode: …" and test the matrix in `src/safety/__tests__/lokahi-runtime.test.ts` |
| R5 | Gateway ignores `modules.lokahi.mode` / profile flags | `src/gateway/interceptor.ts` always calls `evaluateLokahiGateSync` + policy engine when gateway runs; it never imports `modules-config.ts` | Document that `dirgha gateway` is an always-enforcing opt-in surface (starting it is the opt-in); if profile-aware gateway is desired, make it read `resolveModulesConfig()` with a fail-closed default and test both |
| R6 | Hidden hot-path costs when enforced | Per-call manifest read + Ed25519 verify (`checkLokahiManifestToolPolicy` lines 253–324); synchronous `onPreCommit` workspace scan inside the git tool call (`src/security/arniko-hooks.ts` lines 123–134, `MAX_SCAN_FILES = 2000`); gateway ledger append re-verifies chain per append (`docs/safety.md` line 41); `DirghaStreamGuard` evaluates per streaming chunk | Cache manifest verification by mtime+size+digest; consider caching pre-commit scan by tree hash or making it an explicit pre-commit hook; document ledger growth; evaluate once per completed tool call in the stream guard. Measure first with B1–B6 |
| R7 | Version and docs drift across module surfaces | `docs/MODULES.md` table says Dirgha/Avatars/Receipts 2.2.3 while manifest + `package.json` are 2.2.8; Guard package 1.3.3 vs tag `v1.3.2`; Scan 0.2.3 / Cargo 0.2.0 / tag `v0.3.0-pilot.1` / `ARNIKO_MODULE_VERSION` 0.3.0; `src/modules/lokahi/index.ts` defaults version to `"1.4.0"`; Science manifest detects `dirgha-science` while in-repo kit exposes `science-kit`/`python -m science_kit.cli` | Refresh `docs/MODULES.md` from the manifest; align the Lokahi module adapter default with the manifest or require explicit version; add a manifest/detect check for in-repo science-kit; keep external compatibility claims false until tagged releases exist |
| R8 | Absent separate modules must never break core or look "clean" | Savvy unavailable client fails closed with `engine_unavailable`; scan missing binary is `skipped_cli_missing` and exit 2 when none completed; `dirgha modules` detection never executes binaries; governed host throws rather than falling back; lab/science launchers print explicit errors and exit 1 | Keep this contract as a test invariant: for every separate module, add a test that with the binary absent (PATH empty / `SAVVY_BIN` broken) core commands still succeed and the module surface returns a structured error, never a fabricated pass |
| R9 | `dirgha science` security posture is weaker than the rest of the product | `packages/science-kit/README.md`: evaluators execute local code; sandboxing/policy gates are P2; dev receipts are HMAC-SHA256 and Ed25519 is planned; `run_science_cli` refuses `run`/`init`/`pack`/`paper` from desktop | Market `dirgha science run` as trusted-task only; keep the desktop inspector read-only; add a clear warning in `dirgha science --help`; do not present Science as sandboxed or Ed25519-signed yet |
| R10 | `DIRGHA_GOVERNED_MODULES=1` is all-or-nothing and fail-closed | `src/modules/runtime.ts`: missing any of 5 env vars throws; init failure shuts down and throws `Governed module host unavailable`; no fallback | Document exact required env block in one place (done in §2.4); add `dirgha doctor` check that reports which governed-module env vars are missing without printing values |
| R11 | Savvy project-config cannot enable it, but users may expect config merge | `src/cli/main.ts` calls `readSavvyEnabled()` (user config directly); `src/cli/config.ts` comment states the lazy loader reads user config rather than merged project config; `--clean` forces off | Keep the user-level-only rule and state it in the Savvy settings card / docs (a project cannot opt a machine into desktop control); test that a project `.dirgha/config.json` `savvy.enabled: true` is ignored |
| R12 | Unmeasured performance claims could leak into product docs | §3.2: no Guard/Scan/Savvy/module-delta/control-plane benchmarks; 03 marks receipt verify/ledger/policy latency unmeasured; candidate figures from the brief were not found in repo | Adopt the §3.3 lane and a claim rule: a latency/memory number may appear in product docs only with a dated artifact path + command + host + n; otherwise write "unmeasured" |

### Optionality contract (target invariants to keep)

1. **Core never requires a separate module at startup.** Separate modules are
   reached through subcommands/launchers or explicit library imports; nothing is
   auto-installed or auto-started. Verified pattern: `dirgha modules` detection only
   reads files/PATH; Savvy is skipped entirely when disabled; Scan only runs on
   command or hook; Science/Lab launchers exit 1 with a message when absent.
2. **Absent module = structured, honest failure on that surface only.** Examples:
   `lokahi_gate_unavailable` (enforce), `engine_unavailable` (Savvy bridge),
   `skipped_cli_missing` + exit 2 (Scan), `science-kit package not found` (Science),
   `Dirgha Lab SDK is not built` (Lab), `missing-org-policy-fail-closed` (org lock).
3. **Fail mode is a function of profile + surface, not accident.** Off/advisory vs
   enforce for Guard; hooks only when `arniko.enabled` and the hook flag is true;
   Savvy fails closed only when called; governed host fails closed when explicitly
   enabled; spend caps fail closed; billing clean-503 without credentials.
4. **Every toggle is documented in one place with its real key.** See §2.4:
   `~/.dirgha/config.json` (`profile`, `modules.lokahi.*`, `modules.arniko.*`,
   `savvy.enabled`), CLI flags (`--profile`, `--lokahi`, `--no-lokahi`, `--arniko`,
   `--no-arniko`), env vars, and org policy `/etc/dirgha/policy.json` /
   `DIRGHA_ORG_POLICY`.
5. **Org lock is the only non-bypassable floor.** It raises mode and blocks
   `--no-lokahi`/`--no-arniko` with exit 1; fix R3 so the documented schema is the
   one the loader reads.

---

## 5. Verification

### 5.1 How this document was grounded (laptop policy: scoped reads only)

No builds or tests were run in this lane. Only scoped file reads and searches inside
this worktree were used (`rg`/`Get-ChildItem` restricted to `docs/`, `src/`, `crates/`,
`packages/`, `app_server/`, `desktop/`, `bin/`, `profiles/`, `bench/`, `scripts/`).
Heavy verification commands below are for Linux/CI or a cloud sandbox, not the laptop.

### 5.2 Cited paths verified to exist

All paths cited in this document were checked with `Test-Path` on 21 Dec 2026,
including:

- Module map/docs: `docs/MODULES.md`, `modules.manifest.json`,
  `design/modules.schema.json`, `docs/compatibility/README.md`,
  `docs/compatibility/manifest-2026-12-21.json`, `docs/product/README.md`,
  `docs/product/01-WHAT-DIRGHA-IS-NOW.md`,
  `docs/product/03-BENCHMARKS-EVALS-AND-ENGINEERING.md`, `README.md`, `package.json`,
  `profiles/modules.json`, `profiles/solo.stack.json`, `scripts/check-modules-manifest.mjs`.
- Guard: `crates/lokahi-gate/src/lib.rs`, `crates/lokahi-gate/Cargo.toml`,
  `extensions/firefox-mv3/lokahi_gate.wasm`, `src/sdk/gate.ts`,
  `src/sdk/stream-guard.ts`, `src/sdk/types.ts`, `src/sdk/index.ts`,
  `src/sdk/middleware/vercel.ts`, `src/sdk/middleware/mcp.ts`,
  `src/security/arniko-hooks.ts`, `src/security/builtin-secret-scanner.ts`,
  `src/security/skill-scanner.ts`, `src/approvals/model.ts`, `src/approvals/store.ts`,
  `src/approvals/wait.ts`, `src/approvals/adapters.ts`, `docs/APPROVALS.md`,
  `src/safety/modules-config.ts`, `src/safety/policy.ts`,
  `src/safety/lokahi-runtime.ts`, `src/safety/lokahi-crypto.ts`,
  `src/safety/lokahi-conformance.ts`, `src/safety/decision-audit.ts`,
  `src/safety/guard/engine.ts`, `src/safety/guard/decision-log.ts`,
  `src/safety/guard/adapters.ts`, `src/safety/guard/index.ts`, `docs/GUARD.md`,
  `src/gateway/interceptor.ts`, `src/gateway/streaming.ts`,
  `src/gateway/upstream-proxy.ts`, `src/gateway/server.ts`,
  `src/gateway/audit/audit-ledger.ts`, `docs/gateway/ARCHITECTURE.md`,
  `bin/dirgha.mjs`, `src/cli/subcommands/guard.ts`, `src/cli/subcommands/policy.ts`,
  `src/modules/runtime.ts`, `src/modules/host.ts`, `src/modules/contracts.ts`,
  `src/modules/index.ts`, `src/modules/lokahi/index.ts`, `src/modules/lab/index.ts`,
  `docs/safety.md`, `docs/ENTERPRISE_STACK.md`, `docs/APPROVALS.md`.
- Scan: `src/cli/subcommands/scan.ts`, `src/modules/arniko/local-scan.ts`,
  `src/modules/arniko/scan-profile.ts`, `src/modules/arniko/index.ts`,
  `src/modules/arniko/artifact.ts`, `src/security/builtin-secret-scanner.ts`,
  `src/security/arniko-hooks.ts`, `crates/arniko-audit/src/lib.rs`,
  `packages/control-plane/src/scans/ingest.ts`,
  `packages/control-plane/src/scans/routes.ts`,
  `src/modules/arniko/__tests__/fixtures/small-repo`.
- Savvy: `src/mcp/savvy-mcp.ts`, `src/mcp/loader.ts`, `src/cli/main.ts`,
  `src/cli/config.ts`, `src/cli/subcommands/savvy.ts`,
  `src/cli/subcommands/computer.ts`, `src/savvy/bridge.ts`, `src/savvy/contract.ts`,
  `src/savvy/approval.ts`, `src/savvy/processAdapter.ts`, `src/savvy/httpAdapter.ts`,
  `src/savvy/redact.ts`, `src/savvy/fakeAdapter.ts`, `src/savvy/AGENTS.md`,
  `docs/savvy/SURFACES.md`, `app_server/savvy.py`, `app_server/server.py`,
  `app_server/test_savvy.py`, `desktop/src/features/settings/SavvySettings.tsx`,
  `desktop/src/features/settings/SavvySettings.test.tsx`,
  `desktop/src/features/settings/settingsAnchors.ts`,
  `desktop/src/features/computer/ComputerUsePanel.tsx`,
  `desktop/src/features/computer/savvyClient.ts`,
  `desktop/src/features/computer/savvyBrowserAdapter.ts`,
  `desktop/src/generated/app-server.ts`, `protocol/app-server.schema.json`,
  `mobile/www/computer`.
- Pay/Spend: `src/spend/ledger.ts`, `src/spend/policy.ts`, `src/spend/crypto.ts`,
  `src/spend/keyfile.ts`, `src/spend/verify.ts`, `src/spend/types.ts`,
  `src/spend/index.ts`, `src/cli/subcommands/spend.ts`,
  `src/modules/abundance/index.ts`, `packages/control-plane/src/spend/service.ts`,
  `packages/control-plane/src/spend/apply.ts`,
  `packages/control-plane/src/billing/routes.ts`,
  `packages/control-plane/src/billing/provider.ts`,
  `packages/control-plane/src/billing/mock-provider.ts`,
  `packages/control-plane/src/billing/razorpay-api.ts`,
  `packages/control-plane/src/billing/verify.ts`,
  `packages/control-plane/src/billing/scheduler.ts`,
  `packages/control-plane/src/billing/reconcile.ts`,
  `packages/control-plane/src/billing/entitlements.ts`.
- Science/Lab: `packages/science-kit/README.md`, `packages/science-kit/pyproject.toml`,
  `packages/science-kit/docs/SPEC.md`, `src/cli/subcommands/science.ts`,
  `desktop/src/features/science/SciencePanelPage.tsx`,
  `desktop/src/features/science/scienceTransport.ts`,
  `desktop/src-tauri/src/science_runs.rs`,
  `docs/release/desktop-science-inspector-m37.md`,
  `src/cli/subcommands/lab.ts`, `packages/lab-sdk/package.json`,
  `docs/lab/QUICKSTART.md`, `examples/lab-workcell`, and the 20 `packages/lab-*`
  directories.
- Integrations/Avatars/Receipts/separate showcases:
  `packages/integrations/README.md`, `packages/integrations/src/gateway.mjs`,
  `packages/integrations/src/vault.mjs`, `packages/integrations/src/policy.mjs`,
  `packages/integrations/src/approvals.mjs`, `packages/integrations/src/audit.mjs`,
  `packages/integrations/src/catalog.mjs`, `packages/integrations/src/store.mjs`,
  `packages/integrations/src/runtime.mjs`, `packages/integrations/src/mcp.mjs`,
  `packages/integrations/src/server.mjs`, `packages/integrations/src/cli.mjs`,
  `packages/integrations/catalog/providers.json`,
  `packages/integrations/docs/DESIGN.md`, `packages/integrations/docs/DISCOVERY.md`,
  `src/cli/subcommands/integrations.ts`, `docs/architecture/AVATARS.md`,
  `docs/architecture/AVATARS-RELAYS.md`, `docs/architecture/DURABLE-RUNS.md`,
  `packages/control-plane/src/avatars/routes.ts`,
  `packages/control-plane/src/avatars/store.ts`,
  `packages/control-plane/src/avatars/templates.ts`,
  `src/cli/subcommands/avatar.ts`, `packages/control-plane/src/routes.ts`,
  `packages/control-plane/src/config.ts`, `packages/control-plane/README.md`,
  `src/receipts/chain.ts`, `src/receipts/index.ts`, `src/evidence/ledger.ts`,
  `src/evidence/index.ts`, `src/cli/subcommands/evidence.ts`,
  `src/cli/subcommands/receipt.ts`, `docs/receipts.md`,
  `src/identity/adapters.ts`, `docs/identity.md`, `docs/DESIGN.md`.
- Perf/eval evidence: `desktop/evidence/perf/README.md`,
  `desktop/scripts/measure-memory.mjs`,
  `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md`,
  `desktop/evidence/sidecar-start/sidecar-start-2026-12-20T12-04-22-791Z.md`,
  `docs/validation/EFFICIENCY.md`, `docs/validation/efficiency-baseline.json`,
  `scripts/efficiency.mjs`, `bench/README.md`,
  `scripts/benchmark-gateway-latency.mjs`, `docs/operations/SLO.md`,
  `docs/operations/observability-and-cost.md`, `docs/KNOWN-LIMITS.md`,
  `docs/ARCHITECTURE.md`, `docs/architecture/STACK-TAXONOMY.md`,
  `docs/architecture/DIAGRAMS.md`.

### 5.3 Commands a reviewer can run (Linux/CI or cloud sandbox)

```sh
# Manifest / docs checks (do not run on the laptop)
npm run modules:check
npm run test:modules
node bin/dirgha.mjs modules --json
node bin/dirgha.mjs policy status --json

# Spot-check the key code facts cited above
rg -n "PROFILE_PRESETS|loadOrgPolicyLock|resolveModulesConfig" src/safety/modules-config.ts
rg -n "evaluateLokahiGateSync|cachedLokahiSync|lokahi_gate_unavailable" src/safety/policy.ts
rg -n "createRuntimePermissionEngine|checkArnikoToolGuard|advisory|enforce" src/safety/lokahi-runtime.ts
rg -n "DIRGHA_GUARD_LOG|guard-decisions.jsonl|audit_unavailable" src/safety/guard/decision-log.ts src/safety/guard/adapters.ts
rg -n "name: \"scan\"|aliases: \[\"arniko\"\]|builtin|sarif" src/cli/subcommands/scan.ts
rg -n "skipped_cli_missing|MalformedScannerOutput|durationMs: null|60_000" src/modules/arniko/local-scan.ts
rg -n "MAX_SCAN_FILES|MAX_SCAN_FILE_BYTES" src/security/builtin-secret-scanner.ts
rg -n "savvy/status|savvy/set-enabled" app_server/server.py desktop/src/features/settings/SavvySettings.tsx
rg -n "SAVVY_MCP_TIMEOUT_MS|readSavvyEnabled|applySavvyMcpInjection" src/mcp/savvy-mcp.ts src/cli/main.ts
rg -n "DIRGHA_GOVERNED_MODULES|DIRGHA_LOKAHI_URL" src/modules/runtime.ts
rg -n "SciencePanelPage|read_science|list_runs|run_science_cli" desktop/src/features/science desktop/src-tauri/src/science_runs.rs
rg -n "SpendLedger|spendLedgerPath|dryRun" packages/control-plane/src/spend src/cli/subcommands/spend.ts
```

### 5.4 Files created by this lane

- `docs/product/04-MODULES-INTEGRATION-AND-OPTIONALITY.md` — this document only. No
  other files were edited, staged, committed, or pushed.
