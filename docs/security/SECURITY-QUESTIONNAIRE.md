# Security review questionnaire — answer pack

<!-- evidence: packages/control-plane/test/approval-step-up.test.ts packages/control-plane/test/auth-lockout.test.ts packages/control-plane/test/mfa.test.ts packages/control-plane/test/saml.test.ts scripts/__tests__/release-truth.test.mjs -->

**Scope.** Answers for a pilot or enterprise security reviewer, grounded in
this public repository at the current release (`CHANGELOG.md` 2.2.10; last
reviewed 27 December 2026). Every answer names the
evidence path that proves it and carries one status:

- **Verified-with-file** — the behaviour is implemented or documented in the
  cited path.
- **Partial** — the control exists but is scoped, operator-dependent, or has a
  documented gap; read the cited path before relying on it.
- **Gap** — not implemented in this tree, or explicitly stated as absent.

This is a factual mapping, not a certification, audit opinion, DPA or legal
commitment. It does not claim SOC 2, ISO 27001 or a penetration test (see §11).
Companion pages: `docs/security/OVERVIEW.md`, `docs/security/QUESTIONNAIRE.md`,
`docs/security/SOC2-GAP.md`, `docs/security/DATA-FLOW.md`,
`docs/security/TENANCY.md`, `docs/security/DISCLOSURE.md`.

| Section | Topic | Overall reading |
|---|---|---|
| 1 | Data residency and local-first processing | Partial (local-first verified; region attestation is operator duty) |
| 2 | Telemetry | Verified-with-file (off by default) |
| 3 | Credentials and secrets handling | Partial (secrets hashed/sealed; volume and backups not encrypted by app) |
| 4 | Policy enforcement and approvals | Verified-with-file core; Partial limits |
| 5 | Sandboxing | Partial (Linux bwrap verified; other tiers limited or unavailable) |
| 6 | Receipts, audit evidence and offline verification | Verified-with-file core; Partial retention/anchoring limits |
| 7 | Access control, authentication, MFA, SSO | Partial (RBAC/OIDC/SAML/SCIM/TOTP, session step-up and lockout verified; no passkey sign-in) |
| 8 | Tenancy and high availability | Partial tenancy; Gap HA |
| 9 | Dependency and supply-chain security | Partial |
| 10 | Vulnerability disclosure | Verified-with-file (targets published; no support window) |
| 11 | Compliance status | Gap (pre-audit; no SOC 2 / ISO 27001 / pen test) |
| 12 | Incident response and backup | Partial |
| 13 | Logging and observability limits | Partial; Gap SIEM/alerting |

---

## 1. Data residency and local-first processing

### Q1.1 — Where does Dirgha process data by default?
**Answer.** Local-first. The CLI/TUI (`bin/dirgha.mjs` → `src/cli/main.ts`)
needs no account and no server; state lives under `~/.dirgha`. The desktop app
talks to its Python sidecar over JSON-RPC 2.0 on stdio. The Lab SDK runs
offline with JSON files in and one JSON value out. Data leaves the machine only
through the model provider the operator configures (cloud endpoint or local
model server), opt-in telemetry, the npm update check, the optional keyless
search tool, or explicitly configured integrations. A fully offline run against
a local model server leaves no host.

**Status:** Verified-with-file

**Evidence:** `docs/ARCHITECTURE.md`; `docs/security/DATA-FLOW.md` §2.1–§2.2,
§2.5; `docs/AGENT-INTEGRATION.md` §2; `docs/privacy/PRIVACY_AND_DIAGNOSTICS.md`.

### Q1.2 — Where does control-plane data live, and what is the residency unit?
**Answer.** One deployment is one residency unit. `DIRGHA_DB_PATH` selects one
SQLite directory holding the database, its `-wal`/`-shm` files,
`workspaces/<workspaceId>/` and `workspace-history/<workspaceId>.json`; every
workspace in that deployment shares it. There is no per-workspace storage
backend, object store, `DIRGHA_REGION` variable or geo-routing. The region is
fixed by where the operator runs the process, mounts the volume and stores
backups. Sub-processors (OIDC IdP, GitHub/Google OAuth, mail provider, billing
processors, contact webhook, allowlisted MCP servers, inbound SCIM caller) are
reachable only when configured and each receives the minimum for its function.
The application cannot prove that the volume, backup target or sub-processor
sits in a claimed region; that is an infrastructure and contractual control.

**Status:** Partial

**Evidence:** `docs/privacy/DATA-RESIDENCY.md` §1–§2, §5;
`docs/security/DATA-FLOW.md` §2.4, §4; `docs/deploy/env.md`
(`DIRGHA_DB_PATH`).

### Q1.3 — Does data transit a Dirgha relay or a hosted SaaS?
**Answer.** No hosted SaaS exists in this tree; the repository contains server
code, not a running multi-region service. A self-hosted control plane does not
transit a Dirgha relay in this code path. Evidence verification, the pilot
pipeline and the Lab SDK have no outbound network/send code. Any separately
contracted hosted offering must publish its own region and sub-processor list.

**Status:** Verified-with-file

**Evidence:** `docs/privacy/DATA-RESIDENCY.md` §4;
`docs/security/DATA-FLOW.md` §4; `packages/control-plane/README.md`.

### Q1.4 — What can leave the host or deployment?
**Answer.** Documented egress is limited to: the configured model provider
(prompts and context needed for the turn); opt-in telemetry and the version-only
update check (§2); operator-configured integrations listed in Q1.2; explicit
desktop "Sync to control plane" actions (no automatic background upload); and
allowlisted MCP servers (whatever the tool call sends). Evidence verification
and offline exports perform no network calls.

**Status:** Verified-with-file

**Evidence:** `docs/security/DATA-FLOW.md` §1–§4;
`docs/privacy/DATA-RESIDENCY.md` §2, §4.

---

## 2. Telemetry

### Q2.1 — Is CLI telemetry on by default?
**Answer.** No. Telemetry is off by default. The first-run consent prompt
defaults to "no"; the choice is persisted in `~/.dirgha/config.json`
(`telemetry.enabled`). `DIRGHA_TELEMETRY=0|false|off` is a hard kill switch
that skips the prompt and blocks sending; `DIRGHA_TELEMETRY=1` alone does not
enable telemetry without explicit opt-in. Audit sync to a gateway is off by
default too and is controlled by the same toggle: `dirgha telemetry enable`
records the opt-in for the current gateway (`DIRGHA_GATEWAY_URL`, default
`https://api.dirgha.ai`) under `telemetry.auditSync.gateways`, and `dirgha
telemetry disable` clears every gateway opt-in. Commands: `dirgha telemetry
status|enable|disable|endpoint <url>`.

**Status:** Verified-with-file

**Evidence:** `docs/privacy/CLI-TELEMETRY.md`; `docs/security/QUESTIONNAIRE.md`
row 19; `docs/security/DATA-FLOW.md` §2.1.

### Q2.2 — What exactly is sent when telemetry is enabled?
**Answer.** One POST per command to `https://t.dirgha.ai/v1/cli` (override
with `dirgha telemetry endpoint <url>`) containing exactly five top-level
fields: `api_key` (public write-only capture key), `event`, `distinct_id`
(`sha256(sessionId).slice(0, 16)`), `properties` (version, OS bucket
`linux|macos|win|other`, Node major, command name), and `timestamp`. Inputs
are sanitised before sending and other event kinds are dropped. The sender
also accepts a `cli_error` event carrying `properties.error_class` and
exports `trackError` for embedders, but no CLI code path emits it today, so
the only event leaving the CLI is `cli_command`. Never sent: prompts, model
responses, file contents, API keys, home-directory paths, IP, hostname, MAC
address, machine UUID, hardware fingerprint, per-call cost or token counts.

**Status:** Verified-with-file

**Evidence:** `docs/privacy/CLI-TELEMETRY.md` "What we send" / "What we do NOT
send"; `docs/security/DATA-FLOW.md` §2.1.

### Q2.3 — What are the retention rules and crash-report behaviour?
**Answer.** Anonymous events are retained 90 days rolling, then aggregated and
the per-event row deleted. Crash bundles are retained 30 days and are sent only
by an explicit `dirgha doctor --send-crash-report` with a preview of the exact
bytes that will leave (CLI version, OS bucket, Node major, the last recorded
error with home paths and key-shaped strings redacted, the last five audit
entries with details truncated, and environment-variable **names** only) and an
abort option; cancelling sends nothing, and the bundle carries no `dirgha
doctor` output. Telemetry can be disabled at any time with `dirgha telemetry
disable`.

**Status:** Verified-with-file

**Evidence:** `docs/privacy/CLI-TELEMETRY.md` "Crash reports", "Retention";
`docs/security/DATA-FLOW.md` §3.

### Q2.4 — Are there other outbound diagnostic flows?
**Answer.** Three more flows exist beside the opt-in usage ping:

- **The update check** queries the npm registry at most once every six hours
  for the latest `@dirgha/code` version; it sends no prompts, content, keys or
  identifiers and is disabled with `DIRGHA_NO_UPDATE_CHECK=1`.
- **Audit sync** is opt-in per gateway and OFF by default: it runs only when
  telemetry is enabled (`dirgha telemetry enable`, not
  `DIRGHA_TELEMETRY=0|false|off`), the current gateway base URL is opted in
  under `telemetry.auditSync.gateways` in `~/.dirgha/config.json`, and the CLI
  holds an unexpired login token. `dirgha telemetry enable` records the opt-in
  for the gateway in effect at that moment (`DIRGHA_GATEWAY_URL`, default
  `https://api.dirgha.ai`); `dirgha telemetry disable` clears every gateway
  opt-in. While all three hold, at the end of each agent turn the CLI POSTs
  that turn's audit records to
  `https://api.dirgha.ai/api/agent-sessions/<session-id>/logs` (override
  `DIRGHA_GATEWAY_URL`), one entry per request, body `kind`, `ts`, `payload`,
  `sessionId`. The payload is the local audit record — tool name, action,
  resource path/URL, decision and rule ids, writable roots, and tool inputs
  after the secret masker. The telemetry toggle controls it: `dirgha telemetry
  disable`, `DIRGHA_TELEMETRY=0` or `dirgha logout` stops it, and the receiving
  route is not in this repository so its retention cannot be verified from
  this tree.
- **Local span export** is off by default, supports only `file`/`console`
  exporters (no network exporter), and deliberately excludes prompts,
  responses, tool arguments and file contents; `DIRGHA_TELEMETRY=0` also
  overrides span opt-in.

**Status:** Verified-with-file

**Evidence:** `docs/privacy/CLI-TELEMETRY.md` "Update check", "Audit sync to
the gateway";
`docs/OBSERVABILITY.md` §3, §5; `docs/security/DATA-FLOW.md` §2.1.

### Q2.5 — Is there control-plane telemetry or debug logging?
**Answer.** No control-plane usage-telemetry sender or log-shipping pipeline is
documented in this tree. `DIRGHA_CP_DEBUG=1` writes one request line per call to
stderr, is off by default, and is explicitly not to be enabled in production.
The pilot lifecycle event sink is described in §13.

**Status:** Gap (no control-plane telemetry/SIEM pipeline)

**Evidence:** `docs/deploy/env.md` (`DIRGHA_CP_DEBUG`);
`docs/security/QUESTIONNAIRE.md` row 9; `docs/security/SOC2-GAP.md` §2.

---

## 3. Credentials and secrets handling

### Q3.1 — How is control-plane configuration and secret material supplied?
**Answer.** Every control-plane value is an environment variable; nothing is
read from a file at runtime and no credential has a default. The container
image sets `DIRGHA_REQUIRE_DEPLOY_ENV=1`, so a missing `DIRGHA_DB_PATH` or
`DIRGHA_MASTER_KEY` is a named startup refusal (exit `78`), not a first-request
failure. The backup manifest records the master key only as presence
(`master-key-bundled: false`); its value is never written into a bundle.

**Status:** Verified-with-file

**Evidence:** `docs/deploy/env.md`; `deploy/compose/BACKUP-RESTORE.md`
"What a bundle contains", "Key custody".

### Q3.2 — How are user passwords, sessions, tokens and OAuth state stored?
**Answer.** Passwords use `scrypt` (N=16384, r=8, p=1, 64-byte key) with a
per-user salt, stored as `scrypt$N$r$p$salt$hash` and compared with
`timingSafeEqual`; policy is length-only 10–200 characters. OAuth/SCIM-only
accounts carry a non-verifying `!oauth` placeholder hash. Session and CSRF
tokens are 32 random bytes; only their SHA-256 hashes are stored in the session
row (`sessions.ts`). Bearer tokens (`Authorization: Bearer drg_live_…`) are
stored only as SHA-256 hashes; plaintext exists once in the mint response; tokens
are revoked (row retained for audit), not deleted. OAuth/OIDC `state` is 32
bytes, single-use, stored only as SHA-256 and pinned to the browser with a
short-lived HttpOnly cookie.

**Status:** Verified-with-file

**Evidence:** `packages/control-plane/src/auth/passwords.ts`;
`packages/control-plane/src/auth/sessions.ts`;
`packages/control-plane/README.md` "Design notes";
`docs/security/OVERVIEW.md` §2.1, §6.

### Q3.3 — How are signing keys and sealed values protected at rest?
**Answer.** Workspace Ed25519 private keys, sealed MCP environment values and
TOTP secrets are encrypted with AES-256-GCM under `DIRGHA_MASTER_KEY`, which is
supplied from the environment and never stored by the application. TOTP
recovery codes are stored as SHA-256 hashes. Rotation of the master key is a
migration, not an in-place operation: previously encrypted signing keys become
unreadable without the old key, so operators re-encrypt/re-issue while the old
key is present, verify signing, then remove it. The pilot demo key is a
deterministic, publicly labelled demo key, not an operator identity; production
signs with per-host or per-organisation keys via `dirgha evidence`.

**Status:** Partial (key material sealed; database file, volume and backups are
not encrypted by the application; rotation requires a migration)

**Evidence:** `docs/deploy/env.md`; `deploy/compose/BACKUP-RESTORE.md`
"Key custody"; `packages/control-plane/src/auth/mfa.ts`;
`packages/control-plane/README.md`; `docs/KNOWN-LIMITS.md` "Demo signing key";
`docs/privacy/DATA-RESIDENCY.md` §3–§4.

### Q3.4 — How are model provider keys and CLI-side secrets handled?
**Answer.** Model keys come from the environment or a hidden prompt (no echo)
and are stored in `~/.dirgha/keys.json` mode `0600`, never passed in argv.
`dirgha keys list` masks values. Before hosted model requests,
`privacy_mask_text` replaces registered secrets and a limited set of token
prefixes with placeholders; this is explicitly a limited pattern masker, not a
comprehensive PII detector and not a guarantee that all sensitive data is
removed. The desktop sidecar and Tauri host scrub launcher environment
variables before spawning (`app_server/env_scrub.py`,
`desktop/src-tauri/src/sidecar.rs`).

**Status:** Partial (limited masker; local key files rely on the OS-user
boundary)

**Evidence:** `docs/AGENT-INTEGRATION.md` §2.1, §7; `SECURITY.md` §2;
`docs/safety.md` "Limits"; `docs/KNOWN-LIMITS.md` "Desktop release signing";
`app_server/env_scrub.py`; `desktop/src-tauri/src/sidecar.rs`.

### Q3.5 — Is secret scanning available in the product and workflow?
**Answer.** Yes. The CLI ships a zero-dependency deterministic secret scanner
(`dirgha-builtin-secrets`) used when external scanner CLIs are absent, a skill
prompt-injection/supply-chain heuristic scanner run on install and load, and
opt-in Arniko runtime hooks (`onAgentOutput`, `onPreCommit`) that block
hardcoded secrets on writes and scan workspaces before `git commit`/`push`.
External scanners (`gitleaks`, `semgrep`, `trivy`) are orchestrated when
installed and emit SARIF v2.1.0; a missing binary is reported missing rather
than clean.

**Status:** Verified-with-file

**Evidence:** `src/security/builtin-secret-scanner.ts`;
`src/security/skill-scanner.ts`; `src/security/arniko-hooks.ts`;
`docs/ENTERPRISE_STACK.md` §1, §5; `docs/security/OVERVIEW.md` §7.

---

## 4. Policy enforcement and approvals

### Q4.1 — What enforces policy before a tool or agent action executes?
**Answer.** Dirgha Guard (Lokahi) is the canonical policy surface. It evaluates
a deny-wins `allow | ask | deny` rule model (any deny wins, then ask, then
allow, default deny), protects audit credentials with built-in denies, and
fails closed on malformed calls, invalid rule files, evaluation errors and
decision-log/audit write failures. Every decision produces a deterministic
explain trace with masked inputs and a SHA-256 `inputsDigest`/`traceHash`/
`traceId`. The pre-execution WebAssembly gate (`crates/lokahi-gate` →
`extensions/firefox-mv3/lokahi_gate.wasm`, loaded in `src/safety/policy.ts`
and the Rust kernel) screens dangerous shell commands, out-of-scope paths,
secrets in arguments, cloud-metadata/risky network targets and robot joint
speeds. If the gate is missing, unloadable, throws or returns an invalid result,
the call is refused with `lokahi_gate_unavailable`; there is no environment
bypass (`DIRGHA_ALLOW_UNGATED` is ignored).

**Status:** Verified-with-file

**Evidence:** `docs/GUARD.md` §1–§3; `docs/safety.md` "The gate",
"Fail closed"; `SECURITY.md` §2; `src/safety/policy.ts`.

### Q4.2 — What governance profiles and organization lock exist?
**Answer.** Five profiles: `developer` (default; Lokahi off), `safe-dev`
(advisory), `team` (enforce), `enterprise` (enforce + signed manifests +
Ahimsa), `robotics` (enforce + S2). An organization policy lock at
`/etc/dirgha/policy.json` or `DIRGHA_ORG_POLICY` fails closed if missing or
malformed and refuses `--no-lokahi`, `--no-arniko` or a weaker profile with
exit code 1. Inspect with `dirgha policy status`.

**Status:** Verified-with-file

**Evidence:** `docs/ENTERPRISE_STACK.md` §2–§3; `docs/security/OVERVIEW.md`
§3; `README.md` "Progressive governance".

### Q4.3 — How do critical (S2) actions require human approval?
**Answer.** S2 (`S2HardwareOrCritical`) actions require an Ed25519 signature
over the exact tool and canonical input, including timestamp and nonce, from
one configured trusted approver in `DIRGHA_APPROVER_PUBLIC_KEYS`. The request's
own `human_signature_verified` flag is ignored; when an agent fingerprint is
supplied, the approver must be a different key. The default lifetime is 45
seconds; silence, invalid signatures and replayed nonces are refused, and a
valid nonce is recorded only when the action-bound evaluation allows the
action. The TypeScript `lokahi.s2.v1` ticket and native Rust approval are
separate wire contracts and are not interchangeable. The control-plane approval
queue defaults to a 45-second window (`DIRGHA_APPROVAL_TTL_SECONDS`), returns
`410` for a late decision, signs each decision, and keeps an append-only
hash-chained `approval_audit` table with update/delete triggers. The canonical
`dirgha.approval/v1` model binds `inputDigest` and supports idempotent
decisions and expiry.

**Status:** Verified-with-file

**Evidence:** `docs/safety.md` "Safety classes", "S2 approvals";
`SECURITY.md` §2; `src/safety/approval-contract.ts`; `docs/APPROVALS.md`;
`docs/adr/0002-approval-state-machines.md`; `packages/control-plane/README.md`.

### Q4.4 — How do approval UIs handle unknown or expired states?
**Answer.** Per-surface state machines, fail-closed on unknown (ADR-0002).
Desktop, control-plane and CLI keep their own vocabularies rather than forcing
one lossy enum; an unrecognised status maps to an `unknown` presentation with
an empty action list, only an explicit `pending` row exposes a decision, and no
surface derives expiry it was not given. Decisions name the action digest;
approvals that cannot name a digest do not count.

**Status:** Verified-with-file

**Evidence:** `docs/adr/0002-approval-state-machines.md`;
`src/approvals/model.ts`; `src/approvals/store.ts`; `docs/APPROVALS.md`.

### Q4.5 — What approval features are not shipped?
**Answer.** Optional m-of-n quorum is shipped on the control-plane approval
queue (`quorum: { m, n }`, CLI `--quorum=2-of-3`; votes are distinct signed
S2 tickets, deny wins, one ticket one vote ever, fail closed without a
verifier), and the native Rust S2 path stays single-approver. The built-in
TOTP step-up verifier and the env-gated WebAuthn step-up verifier
(`DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1`) are wired behind the `StepUpVerifier`
seam; the historical presence/shape default only applies when no verifier is
configured. Not shipped: multi-steward routing (assigning specific stewards),
desktop/web approval-center rendering of all canonical fields, and a
durable-runner-backed `ApprovalWaiter`.

**Status:** Partial

**Evidence:** `docs/APPROVALS.md` "m-of-n quorum", "State rules", "Remaining
UN4 follow-ups"; `packages/control-plane/src/approvals/quorum.ts`;
`packages/control-plane/src/approvals/totp-stepup.ts`;
`packages/control-plane/src/auth/webauthn.ts`;
`packages/control-plane/test/approval-quorum.test.ts`;
`packages/control-plane/test/approval-stepup-webauthn.test.ts`.

### Q4.6 — What are the stated limits of the policy gate?
**Answer.** The gate is a pattern-based first pass: it will miss some harmful
actions and block some harmless ones, it checks what an agent asks to do rather
than what tools return, and audit coverage is limited to instrumented Dirgha
paths. There is no independent penetration test to bound the miss rate.
Listeners in the cockpit and Gateway process connections sequentially and are
not hardened for untrusted public exposure. A policy decision recorded as
allowed is not a guarantee the action was wise.

**Status:** Partial

**Evidence:** `docs/safety.md` "Limits"; `docs/KNOWN-LIMITS.md`;
`docs/security/SOC2-GAP.md` §1; `docs/security/OVERVIEW.md` §4.

### Q4.7 — Can a request switch on a mock billing rail?
**Answer.** No. The mock billing rail is server configuration only
(`DIRGHA_BILLING_MOCK=1` plus `DIRGHA_BILLING_MOCK_WEBHOOK_SECRET` and
`DIRGHA_BILLING_MOCK_PUBLIC_URL`, read at startup). A request field can neither
enable nor override it, it is never advertised beside a hosted provider, and it
is disabled whenever real provider credentials exist; partial configuration
fails closed. The demo moves no funds.

**Status:** Verified-with-file

**Evidence:** `docs/adr/0003-billing-mock-isolation.md`;
`packages/control-plane/src/billing/routes.ts`;
`packages/control-plane/src/config.ts`.

---

## 5. Sandboxing

### Q5.1 — What process sandbox tiers exist for shell/git tools and the runner?
**Answer.** The TypeScript sandbox policy (`src/safety/sandbox`) has modes
`off` (default, direct spawn), `auto` and `strict`. In `auto`/`strict`, an
enabled command fails closed when no usable adapter exists — it is refused,
never run uncontained. Network is denied by default; `auto` allows explicit
opt-in (`DIRGHA_SANDBOX_NETWORK=allow`), `strict` always denies. Advertised
tiers with honest capability reporting:

| Tier | FS isolation | Network deny | pids/memory caps | seccomp | Snapshot |
|---|---|---|---|---|---|
| `off` (noop) | no | no | no | no | no |
| `bwrap` (Linux) | yes | yes | cgroup v2 where available | x86_64/aarch64 | no |
| `seatbelt` (macOS) | yes | yes | no | no | no |
| `landlock-stub` (Linux) | unavailable (native helper not shipped) | — | — | — | — |
| `windows-unavailable` | unavailable (no JobObject helper) | — | — | — | — |

The Linux `bwrap` tier starts from an empty tmpfs root, binds only a minimal
read-only runtime and the declared writable workdir, hides host paths such as
`/etc/passwd`, `/root`, `/home`, `/sys`, `/var` and host `/tmp`, uses a private
`/tmp` and fresh `/proc` in a PID namespace, drops all capabilities, unshares
namespaces, installs a seccomp-BPF blocklist and applies cgroup v2
`pids.max`/`memory.max` when a writable hierarchy exists.

**Status:** Verified-with-file

**Evidence:** `docs/safety.md` "Process sandbox"; `docs/KNOWN-LIMITS.md`
"Command sandbox"; `src/safety/sandbox/capabilities.ts`;
`src/safety/sandbox/bwrap.ts`; `src/safety/sandbox/seatbelt.ts`;
`src/safety/sandbox/windows.ts`; `src/safety/sandbox/landlock.ts`;
`docs/architecture/RUNNER-SANDBOX.md`.

### Q5.2 — What does the sandbox red-team suite prove, and what are its limits?
**Answer.** `src/safety/sandbox/__tests__/sandbox-redteam.test.ts` exercises
the real Linux bwrap tier where bubblewrap and working namespaces exist, and
skips honestly with the reason where prerequisites are absent. The recorded
2026-12-19 host report (`docs/security/sandbox-redteam-report.json`, Linux,
bwrap 0.9.0, cgroup v2, seccomp) marks as enforced: host filesystem isolation,
network deny (metadata, external host, host loopback), `/sys` absent and PID
namespace hiding, ambient secret environment exclusion, seccomp blocking
`unshare`/`mount`/`chroot`, cgroup pids and memory caps, crash cleanup, and
fail-closed on unknown/unavailable tiers. Limits: bwrap is process-level
isolation sharing the host kernel — not VM/microVM grade and not safe for
hostile multi-tenant code on its own; seccomp is a default-allow blocklist,
not a complete allowlist; there is no egress domain allowlist/proxy, no
per-session secret broker, no filesystem/memory snapshot or restore, and no
microVM tier. The macOS seatbelt tier is not exercised by the Linux red-team
run; pids/memory caps and seccomp are not provided there.

**Status:** Partial (Linux bwrap verified; other tiers limited or unexercised)

**Evidence:** `docs/safety.md` "Red-team verification (DI9)", "Per-tier
guarantees and limits"; `docs/security/sandbox-redteam-report.json`;
`src/safety/sandbox/__tests__/sandbox-redteam.test.ts`.

### Q5.3 — What does the desktop/Python app-server command sandbox do?
**Answer.** `app_server/_upstream/core/harness/sandbox.py` selects a backend
per platform: macOS `sandbox-exec` (seatbelt) with a closed-by-default `.sbpl`
policy; Linux `bwrap` after `_bwrap_usable()` probes whether mount and PID
namespaces can actually be created (five-second timeout, cached for the process
lifetime); Windows a Job Object launcher (`windows_sandbox.py`) using
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` for process-tree isolation and lifetime
management only. Honest boundaries: the Windows Job Object tier does not fence
writes and does not gate network — write restriction stays with explicit
approval; if no backend is available the module returns `"none"` and the
command is unchanged. On Linux, when the probe fails (nested VMs, locked-down
containers), commands run approval-first without the command sandbox instead
of every command failing, and the degradation is logged. The probe tests in
`app_server/test_sandbox_probe.py` use mocks; no test exercises a real `bwrap`,
so when namespaces are denied write-fencing comes from approvals, not the
sandbox.

**Status:** Partial

**Evidence:** `docs/KNOWN-LIMITS.md` "Command sandbox";
`app_server/_upstream/core/harness/sandbox.py`;
`app_server/_upstream/core/harness/windows_sandbox.py`;
`app_server/test_sandbox_probe.py`.

### Q5.4 — Is there a VM/microVM or hostile multi-tenant isolation tier?
**Answer.** No. No microVM tier is implemented; required snapshot capabilities
are refused rather than downgraded. bwrap and seatbelt are process-level
isolation sharing the host kernel. `landlock-stub` and `windows-unavailable`
report unavailable and refuse execution in the TypeScript sandbox; the Python
harness Job Object tier provides process-tree lifetime isolation only. VM-tier
evidence, if any, is tracked separately and must not be inferred from the bwrap
results.

**Status:** Gap

**Evidence:** `docs/safety.md` "Limits";
`docs/architecture/RUNNER-SANDBOX.md` "Adapters", "DI1–DI9 status";
`docs/security/sandbox-redteam-report.json` "limits";
`src/safety/sandbox/windows.ts`.

---

## 6. Receipts, audit evidence and offline verification

### Q6.1 — What audit evidence is recorded locally?
**Answer.** Append-only hash-chained JSONL ledgers. The TypeScript Gateway
appends to `data/gateway_audit.jsonl` with canonical LF-terminated records
carrying index, previous hash, SHA-256 content hash and Ed25519 signature; the
Rust host uses `data/audit-chain.jsonl` with BLAKE3 hashes and canonical
`hash_version: 3` records binding tool name, action digest, safety class,
approval nonce and verdict. Before every append each implementation re-verifies
the complete chain and every signature; blank lines, extra/reordered fields,
invalid UTF-8 and older formats fail closed. Signing keys are random, stored
outside the workspace at `~/.dirgha/audit-keys/…` — specifically
`~/.dirgha/audit-keys/<workspace-id>.key` — with the public key and stable
workspace id in `data/keys/` and trust anchors under `~/.dirgha/audit-trust/`.
Default trust is trust-on-first-use; `DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY` installs
an independently provisioned key.

**Status:** Verified-with-file

**Evidence:** `docs/safety.md` "The ledger"; `docs/ARCHITECTURE.md`;
`docs/AGENT-INTEGRATION.md` §5; `src/safety/audit-log.ts`.

### Q6.2 — What is a receipt and how is it verified offline?
**Answer.** `dirgha.receipt/v1` is the canonical receipt envelope: an exact
field set, RFC 8785 canonical JSON, SHA-256 `payload_sha256`, Ed25519 signature
over the canonical record, and a `key_id` resolved through a trust store (the
receipt never embeds a public key). Receipts are hash-chained in ledgers
(`dirgha.receipt-chain-entry/v1`) with RFC 6962 Merkle inclusion/consistency
proofs and signed epoch checkpoints (`dirgha.receipt-checkpoint/v1`), so
truncation, reordering and tampering fail closed. `verifyReceipt` never throws
on malformed input and returns named reasons (`signature_invalid`,
`unknown_key_id`, `key_revoked`, `replay_detected`, etc.); an unsigned or
keyless legacy record reports the honest `legacy-unchecked` state with
`ok: false`. CLI `dirgha receipt verify` exits `0` verified, `1` failed or
`legacy-unchecked`, `2` usage. `dirgha evidence verify` exits `0` only when the
chain is unbroken and every signature matches the supplied public key (exit `2`
on a broken chain) and works with the service stopped. Decision receipts
(`dirgha.decision-receipt/1`) and evidence bundles
(`dirgha.evidence-bundle/1`) carry a signed checkpoint (`count`, `headDigest`,
`chainDigest`); a tampered bundle names the field that changed. One receipt
exports as a DSSE envelope that verifies offline — an envelope slice compatible
with the SCITT model, not a certified SCITT profile and not a registry claim.

**Status:** Verified-with-file

**Evidence:** `docs/receipts.md`; `src/receipts/receipt.ts`;
`src/receipts/chain.ts`; `src/receipts/merkle.ts`;
`src/receipts/trust-store.ts`; `docs/KNOWN-LIMITS.md` "SCITT / DSSE profile
scope"; `docs/AGENT-INTEGRATION.md` §5.

### Q6.3 — What audit export does the control plane provide?
**Answer.** `GET /api/v1/traces/export` (admin only) returns a
`dirgha.audit-export.v1` bundle in JSON or NDJSON with an
`x-dirgha-bundle-digest` header; it is Ed25519-signed when a workspace signing
key is available and otherwise explicitly `unsigned-digest-only`. Traces are
append-only at the API layer: no trace delete route and no trace TTL/deletion
job. Pilot audit export streams stage changes as NDJSON, capped at 366 days /
50,000 lines, and carries no contact name, address, token or proposal body.
`GET /api/v1/approvals/verify?workspaceId=…` verifies approval record digests
and the per-workspace approval audit chain.

**Status:** Verified-with-file

**Evidence:** `packages/control-plane/README.md` "Audit export and retention",
"Pilot OS"; `docs/APPROVALS.md`; `docs/security/OVERVIEW.md` §5.

### Q6.4 — What are the limits of the evidence system?
**Answer.** A valid signature proves integrity and authorship, not that a
decision was wise or true; Dirgha is not the auditor and does not certify
anyone's compliance. Gateway ledger, Rust host ledger and control-plane policy
traces use different verdict vocabularies and key encodings; they are not
interchangeable and no proof transfers between them. The Guard decision-log
chain is unsigned (it detects edits, mid-chain deletions and reordering, but a
prefix is a valid chain unless `expectedHead`/`expectedCount` is pinned). Local
trust is trust-on-first-use by default and can be defeated by an attacker who
controls the OS account and deletes or rolls back both workspace and external
identity metadata; independently provisioned keys and separately controlled
checkpoint storage are required for stronger guarantees. A scheduled retention
sweep deletes expired approvals after a grace window, rotated audit exports,
closed rate-limit windows, elapsed lockouts, dead sessions/invites/share
tokens, expired single-use rows, terminal operational rows, terminal contact
submissions, billing webhook dedupe rows, the event replay stream and the cost
ledger; there is no automatic retention/purge for traces, evidence bundles,
scans, run records, audit chains, billing orders, pilot records, users or
policies, no bulk tenant-wide export bundle, no legal hold, and no deletion
audit log.

**Status:** Partial

**Evidence:** `docs/safety.md` "Limits"; `docs/GUARD.md` "Honest limits";
`docs/receipts.md` "Limitations"; `docs/privacy/DATA-RESIDENCY.md` §3;
`docs/KNOWN-LIMITS.md` "Compliance wording";
`docs/security/OVERVIEW.md` §5.

---

## 7. Access control, authentication, MFA, SSO

### Q7.1 — What is the authentication boundary for the local CLI and desktop?
**Answer.** The OS user account is the boundary; the local CLI needs no Dirgha
account and reads provider keys from the environment or `~/.dirgha/keys.json`
(mode `0600`). `dirgha web` is a read-only loopback dashboard on `127.0.0.1`
that never binds `0.0.0.0`. `hostd` binds `127.0.0.1` only. `dirgha cockpit`
serves `/api/*` behind a bearer token printed once at startup (or
`--cockpit-token` / `DIRGHA_COCKPIT_TOKEN`), sends no cross-origin headers and
refuses non-local listen addresses unless a token is set. A process running as
the same OS user is inside the trust boundary.

**Status:** Verified-with-file

**Evidence:** `docs/security/OVERVIEW.md` — see
`docs/security/OVERVIEW.md` §1; `docs/AGENT-INTEGRATION.md` §2.1, §8;
`docs/safety.md` "The cockpit", "The ledger"; `docs/host-exec.md`;
`docs/KNOWN-LIMITS.md` "Host transport".

### Q7.2 — Which sign-in methods does the control plane implement?
**Answer.**

| Method | Mechanism | Status |
|---|---|---|
| Password | `scrypt` (N=16384, r=8, p=1, 64-byte key), per-user salt, `timingSafeEqual`; length 10–200 only | Verified-with-file |
| Cookie session | `dirgha_session` HttpOnly cookie + double-submit CSRF (`dirgha_csrf` cookie must match `x-dirgha-csrf` header and the session row's hash); TTL `DIRGHA_SESSION_TTL_HOURS` default 168; `DIRGHA_SECURE_COOKIES=1` behind TLS | Verified-with-file |
| Bearer token | `Authorization: Bearer drg_live_…`; only SHA-256 stored; plaintext once in mint response; revoke not delete | Verified-with-file |
| GitHub / Google OAuth | Authorization-code flow with PKCE (S256) only; 32-byte single-use `state` (SHA-256 stored, consumed atomically) pinned to browser in short-lived HttpOnly `dirgha_oauth` cookie; unverified provider email refused `403 oauth_email_unverified` | Verified-with-file |
| Generic OIDC SSO | Discovery document, JWKS signature check, `iss`/`aud`/`azp`/`exp`/`iat`/`nbf`/`nonce`, 60 s skew; boolean-true `email_verified` required (claim name configurable, e.g. Entra ID `xms_edov`); group claims map to roles (`OIDC_ROLE_MAP`), `owner` refused from claims, default role `viewer`/`approver` never escalates; back-channel logout served only when the provider advertises support, otherwise 404 and the session ends by logout or expiry | Verified-with-file |
| SAML 2.0 SSO | Service-provider Web Browser SSO: SP metadata (`/api/auth/saml/metadata`), HTTP-Redirect AuthnRequest (`/api/auth/saml`), HTTP-POST ACS (`/api/auth/saml/acs`); XMLDSig against the configured IdP certificate (SHA-256+, SHA-1 refused), Conditions/NotBefore/NotOnOrAfter, Audience, InResponseTo, Recipient, single-use assertion ID, 60 s skew; group attributes map to roles (`SAML_ROLE_MAP`), `owner` refused; same session/CSRF cookies and step-up semantics as password/OIDC login; disabled until `SAML_ENTITY_ID`, `SAML_ACS_URL` and IdP metadata are configured; no IdP-initiated SSO, single logout, encrypted assertions or SP-signed AuthnRequests | Verified-with-file |
| Inbound SCIM 2.0 | `/scim/v2/…` Users and Groups scoped to one configured workspace (`DIRGHA_SCIM_WORKSPACE_ID` + `DIRGHA_SCIM_BEARER_TOKEN`; `503` until both set); can never grant `owner`; deprovision (`active=false`) removes membership, drops SSO grant and revokes live sessions; no outbound SCIM client | Verified-with-file |
| TOTP MFA | Optional per-user RFC 6238 TOTP (`/api/v1/auth/mfa/enroll|activate|status|disable`, `/api/v1/auth/login/mfa`); secret sealed AES-256-GCM with `DIRGHA_MASTER_KEY`; recovery codes SHA-256 hashed; single-use 5-minute challenge, 5 attempts; `503 master_key_unconfigured` without master key; login unchanged for users without MFA | Verified-with-file |
| Session step-up | `POST /api/v1/auth/step-up` accepts exactly one of the account password or a fresh TOTP code (`totpCode`, or `method=totp` + `code`), persists `sessions.step_up_at`, and high-risk approval approves (`high`/`critical` default, 300 s TTL) fail closed with `403 step_up_required` without fresh browser-session re-authentication; deny decisions are never blocked; failed password/TOTP attempts count toward the login lockout buckets | Verified-with-file |
| Failed-login and approval step-up lockout | Persistent SQLite `login_lockouts`: per normalized email and per client IP buckets (`DIRGHA_AUTH_LOCKOUT_*`; default enabled, 5 per email, 20 per IP, 900 s window and lockout) plus a separate per-user `approval-stepup:<userId>` bucket; the Nth failure is `429 account_locked` with `Retry-After`; a store read failure fails closed (`429 lockout_unavailable`); an admin/owner can clear a workspace member's email and approval step-up buckets via `POST /api/v1/workspaces/:workspaceId/lockouts/unlock` (no unlock UI; IP buckets are never cleared); not covered: OAuth/OIDC/SAML/SCIM logins, local CLI approvals, account-unlock UI and IP-bucket unlock | Verified-with-file |

**Status:** Verified-with-file (for the methods listed)

**Evidence:** `packages/control-plane/src/auth/passwords.ts`,
`sessions.ts`, `oauth.ts`, `oidc-routes.ts`, `oidc-discovery.ts`,
`oidc-tokens.ts`, `oidc-roles.ts`, `saml.ts`, `saml-routes.ts`,
`saml-config.ts`, `saml-xml.ts`, `scim.ts`, `scim-routes.ts`, `mfa.ts`,
`routes.ts`, `lockout.ts`; `packages/control-plane/src/approvals/step-up.ts`,
`stepup-lockout.ts`, `totp-stepup.ts`;
`packages/control-plane/test/mfa.test.ts`,
`packages/control-plane/test/auth-lockout.test.ts`,
`packages/control-plane/test/auth-lockout-unlock.test.ts`,
`packages/control-plane/test/approval-step-up.test.ts`,
`packages/control-plane/test/saml.test.ts`; `docs/deploy/env.md`;
`docs/security/OVERVIEW.md` §2.1; `docs/security/SAML-SSO.md`;
`docs/AGENT-INTEGRATION.md` §3.3; `docs/APPROVALS.md`.

### Q7.3 — Which identity features are absent?
**Answer.** The remaining identity gaps are WebAuthn passkey sign-in
(passkeys are an env-gated approval step-up verifier, not a login ceremony),
SSO-enforced MFA, session-anomaly detection, an account-unlock UI (a workspace
admin/owner can unlock a member's email and approval step-up buckets through
`POST /api/v1/workspaces/:workspaceId/lockouts/unlock`, but there is no UI),
and a generic privileged-action re-authentication beyond the approval step-up.
SAML 2.0 SP-initiated SSO is implemented (`docs/security/SAML-SSO.md`); SAML
single logout, IdP-initiated SSO, encrypted assertions and SP-signed
AuthnRequests are not. Session-level step-up re-authentication is implemented
for high-risk control-plane approvals
(`packages/control-plane/src/approvals/step-up.ts`; `POST /api/v1/auth/step-up`
accepts the account password or TOTP), and persistent failed-login and
approval step-up lockout is implemented
(`packages/control-plane/src/auth/lockout.ts`,
`packages/control-plane/src/approvals/stepup-lockout.ts`; SQLite
`login_lockouts`; defaults 5 per email / 20 per IP, 900 s window and
lockout). For approval `stepUp` methods other than the built-in TOTP verifier
(`packages/control-plane/src/approvals/totp-stepup.ts`), an env-gated in-tree
WebAuthn assertion verifier is available (`DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1`);
passkey sign-in is not implemented. Password policy is length-only; formal
complexity/reuse/expiry must be enforced at the IdP if required.

**Status:** Gap

**Evidence:** `docs/security/OVERVIEW.md` §2.1;
`docs/security/SOC2-GAP.md` §1; `docs/APPROVALS.md` "Approval step-up proof
lockout"; `packages/control-plane/README.md` "Failed-login lockout and
approval step-up"; `docs/security/QUESTIONNAIRE.md` rows 2, 7.

### Q7.4 — What is the RBAC model and how is tenant authorization enforced?
**Answer.** Four ordered roles — `owner` > `admin` > `approver` > `viewer` —
enforced per endpoint. Examples: a `viewer` is read-only on the pilot queue;
anonymous callers get `401`; a member of another workspace gets `403` with no
hint that the row exists. OIDC and SAML group mappings are rewritten into
`workspace_members` at each sign-in only for SSO-granted memberships recorded
in `oidc_role_grants`, so hand-set roles are not quietly undone. Workspace API
tokens are scoped to their workspace and require the creator to remain a member
with at least the token's role; removing or demoting a member revokes that
member's live tokens in that workspace; SCIM deprovision revokes tokens and
sessions. Chat quota authorization happens before plan lookup. Publishing or
deleting artifacts requires `admin`/`owner`. MCP server registration is an
admin act and each tool call is an approver act judged by the gate, with exact
name/command/args/envKeys allowlist matching. Pilot retention purge requires
admin, the previewed cutoff and `{"confirm": true}`, refuses a newer cutoff,
never deletes open requests and deletes at most 500 rows per call.

**Status:** Verified-with-file

**Evidence:** `packages/control-plane/README.md` — see
`packages/control-plane/README.md` "Endpoints", "Pilot OS", "MCP servers,
gated"; `docs/security/TENANCY.md`; `docs/security/OVERVIEW.md` §2.2, §3.

### Q7.5 — What rate limiting and abuse controls exist?
**Answer.** A sliding-window limiter per client address or email on public
routes (pilot intake, leads, shares, contact, IdP auth attempts; e.g. intake
defaults 5 per address and 3 per contact email per 10 minutes), persisted
write-through to SQLite (`rate_limit_hits`) with an in-memory fast path so a
restart does not hand out a fresh budget (`DIRGHA_RATE_LIMIT_PERSIST=0` keeps
counters in-process only). Separately, failed-login and approval step-up
lockout is persisted in SQLite (`login_lockouts`;
`packages/control-plane/src/auth/lockout.ts`,
`packages/control-plane/src/approvals/stepup-lockout.ts`): defaults are
enabled, 5 failures per normalized email, 20 per client IP, 900 s window and
900 s lockout, with `429 account_locked` + `Retry-After`; a store read failure
fails closed (`429 lockout_unavailable`). OAuth/OIDC/SCIM logins and the local
CLI approval store are not covered by lockout. There is no WAF, bot management
or edge abuse control in-tree; treat the limiter as defense-in-depth, not a
boundary.

**Status:** Partial

**Evidence:** `packages/control-plane/src/http/rate-limit.ts`;
`packages/control-plane/src/auth/lockout.ts`;
`packages/control-plane/src/approvals/stepup-lockout.ts`;
`packages/control-plane/README.md` "Persisted rate limits and automatic
retention", "Failed-login lockout and approval step-up";
`docs/deploy/env.md` (`DIRGHA_PILOT_INTAKE_LIMIT`,
`DIRGHA_PILOT_INTAKE_EMAIL_LIMIT`); `docs/security/QUESTIONNAIRE.md` row 25;
`docs/pilot-operations.md` §1; `docs/security/SOC2-GAP.md` §1.

---

## 8. Tenancy and high availability

### Q8.1 — How many tenants share one deployment, and what isolation is proven?
**Answer.** Multiple workspaces share one SQLite database, one volume and one
region; the residency unit is the deployment, not a workspace. Tenant
authorization invariants (token scoping, membership demotion revocation, chat
quota ordering, artifact authorization) are covered by focused control-plane
tests and documented in `docs/security/TENANCY.md`. That is not a claim of
complete tenant isolation, network isolation, encryption-at-rest guarantees or
data-residency certification. For stronger isolation, run separate
single-tenant deployments (separate database and volume).

**Status:** Partial

**Evidence:** `docs/security/TENANCY.md`; `docs/privacy/DATA-RESIDENCY.md`
§1; `docs/security/OVERVIEW.md` §8; `docs/KNOWN-LIMITS.md` "High availability
and multi-tenancy".

### Q8.2 — Is high availability, failover or multi-region offered?
**Answer.** No. ADR-0001 keeps the control plane single-writer on SQLite: one
active writer per database, no Postgres driver, and process-local login
throttles, rate limits, SSE replay, metrics, ACP session maps, OIDC caches and
billing scheduling. Multiple active instances against one SQLite file are a
corruption path, not scale-out. The reference Compose topology is one
container, one writer, one durable volume, no failover; a restart is recovery
from process failure, not HA. The Helm chart runs one replica on SQLite and
rejects `replicaCount > 1`, `database.type: postgres` and `hpa.maxReplicas > 1`
at render time; the enterprise overlay is a non-HA overlay. True HA requires a
separate implementation project (Postgres repository port, shared coordination,
durable workers, failover exercises) that has not been built; the proposed
design and acceptance criteria are in `docs/design/store-ha-design.md`.

**Status:** Gap

**Evidence:** `docs/adr/0001-single-writer-sqlite.md`;
`docs/KNOWN-LIMITS.md` "High availability and multi-tenancy";
`docs/security/OVERVIEW.md` §8; `deploy/compose/README.md`;
`deploy/helm/dirgha/values-enterprise.yaml`;
`docs/design/store-ha-design.md` (proposed, not implemented);
`docs/security/SOC2-GAP.md` §2.

### Q8.3 — What availability, RPO and RTO commitments exist?
**Answer.** No availability SLA, failover promise or performance SLA is
claimed. Budgets are measured on named hardware with published raw samples, not
a universal guarantee. RPO equals the backup interval (up to 24 hours with the
daily 02:00 backup). RTO is measured by the single-host kill/restore drill
(`scripts/db-kill-restore-drill.mjs`): on 2026-12-30, a 203.7 MB database
restored from its backup bundle after `SIGKILL` and host-volume loss reached
health in a median 1,166 ms (5 runs, 1,111–1,318 ms), losing exactly the 10
acknowledged writes made after the backup and preserving all 5 before it. That
is a same-host, same-disk-class measurement, not a production RTO and not a
failover claim. The draft SLA schedule in `docs/operations/SLA-SCHEDULE.md`
proposes 99.9% monthly availability for a signed enterprise agreement; it is
not in force. Host loss is downtime until the volume is restored elsewhere.

**Status:** Gap (no signed SLA); Partial (single-host RTO/RPO measured)

**Evidence:** `docs/KNOWN-LIMITS.md` "Performance";
`docs/operations/BACKUP-RESTORE-DRILL.md` "RPO / RTO targets", "Honest gaps";
`docs/operations/RTO-RPO-DRILL.md`; `docs/operations/SLA-SCHEDULE.md`;
`docs/operations/SLO.md`; `docs/security/QUESTIONNAIRE.md` row 23.

### Q8.4 — What crash recovery exists for durable runs?
**Answer.** `DurableRunner` journals state, resumes from the last durable
checkpoint and reclaims abandoned leases. The lease-expiry crash-recovery test
(`packages/control-plane/test/runner-crash-recovery.test.ts`) is committed with
an injected fake clock and runs in CI (`control-plane-runner-tests`), but no CI
workflow runs the full `npm run test:control-plane` glob (~100 files); the
security-critical approval, lockout and retention suites are gated separately
by `control-plane-security-tests` (`npm run test:security`). There is no
chaos/fault-injection test against a real process kill and no multi-host
failover: recovery is lease expiry on one host with one SQLite writer.

**Status:** Partial

**Evidence:** `docs/KNOWN-LIMITS.md` "Durable runs and crash recovery";
`docs/architecture/DURABLE-RUNS.md`;
`packages/control-plane/test/runner-crash-recovery.test.ts`;
`docs/adr/0001-single-writer-sqlite.md`.

---

## 9. Dependency and supply-chain security

### Q9.1 — What release integrity, SBOM and provenance controls exist?
**Answer.** The release workflow (`.github/workflows/publish.yml`) on a `v2.*`
tag checks the tag matches `package.json`, runs `npm ci` + lint + typecheck +
build + test + packaged-install smoke, and publishes with npm trusted
publishing (OIDC) and provenance. Rust native-host binaries are built
cross-platform after `cargo test --workspace`, each with a SHA-256 checksum.
The WASM gate is built reproducibly with a pinned toolchain and must match the
in-tree pin hash or the release fails. CycloneDX and SPDX SBOMs are generated
from the lockfile (`npm sbom --package-lock-only`) and manifest; SBOMs,
checksums and artefacts are signed keyless with cosign (`sign-blob`) and
attached to the GitHub Release. A separate OpenSSF Scorecard workflow uploads
SARIF results.

**Status:** Verified-with-file (workflow and scripts exist in-tree)

**Evidence:** `.github/workflows/publish.yml`;
`.github/workflows/scorecard.yml`; `docs/security/OVERVIEW.md` §7;
`docs/SUPPLY-CHAIN.md`.

### Q9.2 — How are dependency updates and licences governed?
**Answer.** Lockfile-only installs (`npm ci`) with committed lockfiles for the
root and `desktop/`; the Python sidecar lock
(`desktop/sidecar-requirements.lock`) is hash-pinned (67 packages, 1,681
sha256 hashes) and installed by pip with hash enforcement. Renovate
(`renovate.json`) sets a 7-day `minimumReleaseAge`; Dependabot
(`.github/dependabot.yml`) sets cooldowns (7 days default, 14 for major). The
Rust licence/ban/source policy is in `deny.toml` for the root workspace only
(`desktop/src-tauri` is a separate workspace); `cargo-deny` and `cargo-audit`
were not installed on the baseline host, so that policy has not been validated
by a run. npm `ignore-scripts` remains off (`.npmrc`) because the native SQLite
binding is built by an install script — a documented residual gap.

**Status:** Partial

**Evidence:** `docs/SUPPLY-CHAIN.md`; `deny.toml`; `renovate.json`;
`.github/dependabot.yml`; `.npmrc`; `desktop/sidecar-requirements.lock`.

### Q9.3 — What known dependency advisories remain open?
**Answer.** `SECURITY.md` §4 (state verified 3 December 2026 against
lockfiles) lists three open items knowingly not fixed: `tar` 7.5.23 (High,
install-time only via an optional dependency subtree; fix requires `tar` 8 or
dropping the dependency), `cookie` 0.18.1 (Medium, nil reachability on the
Windows target, accepted risk), and `glib` 0.18.5 (Medium, Linux GUI builds
only, blocked on upstream stack). `cross-spawn` is closed by a root override to
7.1.2; the root override does not propagate to `desktop/` or `harness/`, which
have their own lockfiles and must be re-checked independently. Scanners will
keep reporting the open items until follow-up work lands; the register is
re-verified against lockfiles at each release.

**Status:** Partial (documented accepted risk, not remediated)

**Evidence:** `SECURITY.md` §4; `docs/security/OVERVIEW.md` §7;
`docs/security/SOC2-GAP.md` §1.

### Q9.4 — How are SBOM, VEX and scan evidence ingested and produced?
**Answer.** The control plane ingests SARIF, CycloneDX, OpenVEX, CSAF and
scanner JSON as scan evidence via `POST /api/v1/scans/ingest`
(`packages/control-plane/src/scans/ingest.ts` maps OpenVEX/CSAF judgements from
their status vocabularies). The CLI orchestrates locally installed scanners
into SARIF v2.1.0 and reports a missing binary as missing rather than clean.
The `dtrack_generate_vex` MCP tool parses CycloneDX 1.6, SPDX 3.0, Cargo.lock
or package-lock.json and emits a caller-signed CSAF 2.0/VEX bundle using
`DIRGHA_DTRACK_SIGNING_KEY` outside the workspace; no VEX statements are
invented by default. The built-in secret scanner and skill scanner work offline
(§3.5).

**Status:** Verified-with-file (ingestion and tooling); Partial for continuous
scanning coverage — not every dependency set is scanned in CI (`cargo-deny`,
`cargo-audit`, Rust crate SBOMs not run on the baseline host)

**Evidence:** `packages/control-plane/src/scans/ingest.ts`;
`docs/mcp-tools.md`; `docs/ENTERPRISE_STACK.md` §5;
`docs/security/OVERVIEW.md` §7; `docs/SUPPLY-CHAIN.md`.

### Q9.5 — What are the desktop release and Rust SBOM gaps?
**Answer.** The desktop installer pipeline
(`.github/workflows/desktop-release.yml`) fails closed for production tags,
validates platform signing credentials, builds the Python sidecar and verifies
installers before attaching `SHA256SUMS.txt`; releases stay drafts until
manual promotion. However, signed desktop installers are not yet proven: no
credentialed tag run has succeeded end-to-end; `.deb` is excluded, Linux
AppImage signing and macOS notarization have not been exercised on a
credentialed runner. The release SBOM covers the locked desktop npm dependency
graph only; Rust crate SBOMs are not generated (no `cargo-cyclonedx` on the
runner), so the Rust/Tauri dependency set remains a supply-chain gap.

**Status:** Gap (signed desktop installers unproven; Rust crate SBOMs absent)

**Evidence:** `docs/KNOWN-LIMITS.md` "Desktop release signing";
`docs/desktop/RELEASE.md`; `.github/workflows/desktop-release.yml`.

---

## 10. Vulnerability disclosure

### Q10.1 — How does a researcher report a vulnerability?
**Answer.** Privately to `hello@dirgha.ai` with `SECURITY` in the subject;
public GitHub issues are explicitly not the route. Reports should include the
affected version, platform, reproduction steps, observed vs expected behaviour
and believed impact, with secrets redacted. There is no published bug-bounty or
paid programme. Only the current release line is covered; no separate version
support window or LTS policy is published, source builds are covered only at a
tagged release commit, and forks/unofficial mirrors are out of scope.

**Status:** Verified-with-file

**Evidence:** `SECURITY.md` §1; `docs/security/DISCLOSURE.md` §1–§2;
`docs/security/OVERVIEW.md` §10.

### Q10.2 — What response targets and safe-harbour wording are published?
**Answer.** The response targets are acknowledgement within 48 hours and a remediation status update within 14 days. Patch, CVE and CSAF publication have no fixed
deadline and depend on severity, reproducibility and maintainer capacity. The
safe-harbour wording is maintainer-intended practice, not legal advice, and
does not create a contractual SLA, bounty entitlement or advisory obligation.
If a report is ruled out of scope or duplicate, the acknowledgement should say
so; scanner-finding reachability disputes go through the same private route.

**Status:** Verified-with-file (published targets; not measured)

**Evidence:** `SECURITY.md` §1; `docs/security/DISCLOSURE.md` §3–§6.

### Q10.3 — Is there a published version support window or advisory feed?
**Answer.** No version support window (for example N-1 months or LTS) is
published in this tree; the gap is stated in `DISCLOSURE.md` and treat only
the current release as covered until maintainers publish one. There is no
bug-bounty route and no guaranteed publication schedule for CVEs or advisories.

**Status:** Gap (no version support window; no fixed advisory deadline)

**Evidence:** `docs/security/DISCLOSURE.md` §2–§3; `SECURITY.md` §1.

---

## 11. Compliance status

### Q11.1 — Is Dirgha SOC 2 or ISO 27001 certified, or independently penetration-tested?
**Answer.** No. Dirgha is pre-audit: SOC 2 Type I and II, ISO 27001 and an
independent penetration test are stated roadmap items, not obtained. An
internal independent review has been performed; no third-party penetration test
or security certification is claimed. `docs/security/SOC2-GAP.md` is a gap
reading of public repository artefacts against the five SOC 2 Trust Services
Categories — not an audit, Type I/II report, opinion, or claim that any
criterion is met.

**Status:** Gap (no certification or third-party pen test)

**Evidence:** `README.md` "Known limits"; `docs/KNOWN-LIMITS.md` "Compliance
wording"; `docs/security/SOC2-GAP.md`; `docs/safety.md` "Limits";
`SECURITY.md` §2.

### Q11.2 — What compliance-adjacent evidence and gaps are documented?
**Answer.** `SOC2-GAP.md` records current evidence and gaps per family
(Security CC1–CC7, Availability A1, Confidentiality C1, Processing Integrity
PI1, Privacy P1–P8). Documented evidence includes pinned release change
control, OIDC/OAuth/SAML/SCIM/RBAC, hashed credential storage, digest-bound
approvals, the fail-closed WASM gate, offline-verifiable signed receipts,
persistent failed-login and approval step-up lockout, high-risk approval
session step-up, scan evidence ingest and an advisory register. Documented
gaps include missing WebAuthn passkey sign-in, SSO-enforced MFA, session-anomaly
detection and an account-unlock UI (the API-level admin unlock for workspace
members exists; no UI), pattern-based gate without an independent
assessment, no HA, application-level encryption absent for DB/volume/backups,
limited secret masking, no per-tenant keys or cryptographic erasure, a
retention sweep that covers expired and terminal operational rows but not
traces, evidence bundles, scans, run records, audit chains, billing orders,
pilot records, users or policies, no workspace delete endpoint, no
DPA/sub-processor list for a hosted service in-tree, no privacy notice beyond
telemetry, no data-subject request workflow, and no legal hold or deletion
audit log.

**Status:** Partial

**Evidence:** `docs/security/SOC2-GAP.md` §1–§6;
`docs/privacy/CLI-TELEMETRY.md` "Compliance";
`docs/privacy/DATA-RESIDENCY.md` §3–§5.

### Q11.3 — Does Dirgha certify a customer's compliance?
**Answer.** No. Dirgha produces evidence a customer's auditor can check
offline (a tampered bundle fails verification and names the field). Dirgha is
not the auditor and does not certify anyone's compliance; a valid receipt
proves what was decided and recorded, not that a decision was wise. The
repository offers no legal-adequacy decision, DPA or hosted-service
sub-processor list.

**Status:** Verified-with-file (as a stated negative)

**Evidence:** `docs/KNOWN-LIMITS.md` "Compliance wording";
`docs/ARCHITECTURE.md`; `docs/receipts.md` "Limitations";
`docs/privacy/DATA-RESIDENCY.md` header.

---

## 12. Incident response and backup

### Q12.1 — What incident-response runbook exists?
**Answer.** `docs/pilot-operations.md` §7 documents the "first five minutes of
an incident": read the pilot metrics endpoint, export the stage audit for the
day, read the event sink around the same instant, stop the service and restore
the newest verified backup if the database is damaged (comparing printed audit
length), and record the backup file, restore output and metrics snapshots in an
incident note. `docs/operations/INCIDENT-RESPONSE-COMMS.md` adds the
company-wide plan: Sev1–Sev4 mapping, roles, first 15 minutes, evidence
preservation, communication cadence, customer templates, privacy escalation,
post-incident review and a tabletop/game-day record.
`docs/operations/SLA-SCHEDULE.md` is a draft schedule for a signed enterprise
agreement (not in force), `docs/operations/STATUS-PAGE.md` documents the
static status-page generator, `docs/operations/ONCALL-ROTA.md` and
`ops/oncall-rota.template.yaml` are the rota procedure and template, and
`docs/operations/RTO-RPO-DRILL.md` records the measured single-host
kill/restore numbers. There is no signed SLA, hosted status page, staffed 24x7
rota or named second engineer yet; for a self-hosted deployment the operator
owns detection and escalation.

**Status:** Partial

**Evidence:** `docs/pilot-operations.md` §7; `docs/support.md`;
`docs/operations/INCIDENT-RESPONSE-COMMS.md`; `docs/operations/SLA-SCHEDULE.md`;
`docs/operations/STATUS-PAGE.md`; `docs/operations/ONCALL-ROTA.md`;
`docs/operations/RTO-RPO-DRILL.md`; `SECURITY.md` §1;
`docs/security/SOC2-GAP.md` §2, §6; `docs/security/QUESTIONNAIRE.md` row 16.

### Q12.2 — How do control-plane backup and restore work?
**Answer.** `scripts/backup-control-plane.mjs` takes a consistent SQLite
snapshot with `VACUUM INTO` and writes a bundle directory (`<db-file>` +
`manifest.json` + `config.metadata.json` + `SHA256SUMS`, directory `0700`,
files `0600`) while the service runs. The master key is never bundled
(`master-key-bundled: false`, presence recorded only). `scripts/restore-control-plane.mjs`
verifies checksums, manifest, config metadata, SQLite `integrity_check`, schema
version and row counts before touching the target, refuses a non-empty target
without `--force`, and rolls back on failure. Limits: the bundle is plaintext
SQLite and is not encrypted by the tool (protect/encrypt at the destination);
workspace files and history are not in the bundle; the master key is not in the
bundle; off-host copy, retention and encryption are operator duties; only the
`VACUUM INTO` snapshot is included (the WAL window); a restore is not a
failover path. Never copy a live database file by hand while ignoring its
`-wal`/`-shm`.

**Status:** Partial (mechanism verified; encryption, off-host copy, workspace
files and scheduling are operator duties)

**Evidence:** `deploy/compose/BACKUP-RESTORE.md`;
`docs/operations/BACKUP-RESTORE-DRILL.md`; `docs/security/DATA-FLOW.md` §3;
`scripts/backup-control-plane.mjs`; `scripts/restore-control-plane.mjs`.

### Q12.3 — Is the restore drill tested, and what remains manual?
**Answer.** `scripts/backup-restore-drill.mjs` (`npm run backup:drill`)
automates steps 1–5 of the runbook: seed or stage a database, take a real
bundle, restore it into a scratch directory, re-check `PRAGMA integrity_check`,
schema version, row counts and database SHA256 against `manifest.json`, then
start the control-plane server against the restored database on an ephemeral
localhost port, require `GET /api/v1/health` to answer 200 with a valid JSON
body, and read a restored workspace and evidence row back through the API. It
stops the service and deletes every scratch directory afterwards (on success
and failure) and reports measured durations plus an RTO from restore start to
healthy. Still manual: cryptographic evidence verification with a trusted key,
master-key custody and signing smoke tests, off-host copy/retention and a
production-VM RTO; nothing schedules the drill. Without `--db` the script needs
`node:sqlite`; when that module is missing it prints an explicit SKIP with the
reason instead of pretending to pass. The drill is intended quarterly and after
every schema migration or key-custody change; backups hold personal data and
must be restricted and deleted under the same retention window as the records
they contain.

**Status:** Partial

**Evidence:** `docs/operations/BACKUP-RESTORE-DRILL.md` "Automated drill
script", "Honest gaps"; `docs/KNOWN-LIMITS.md` "Backup and restore";
`docs/pilot-operations.md` §3–§4; `scripts/backup-restore-drill.mjs`.

---

## 13. Logging and observability limits

### Q13.1 — What local observability exists for agent runs?
**Answer.** Hard per-run budget caps (tokens, estimated USD, tool calls,
sandbox tool calls/ms) are enforced in `runAgentLoop` before provider requests,
after usage recording and before tool calls; hitting a cap stops the run with
`stopReason: "budget"`, emits an escalation audit entry and exits the one-shot
CLI with code 75. A per-turn cost ledger (`~/.dirgha/cost/ledger.jsonl`)
records `costStatus` as `estimated`, `free` or `unknown` (never guessed) and
reconciles in micro-USD. OTel-compatible span export is off by default,
file/console only, no network exporter, and its attributes exclude prompts,
responses, tool arguments and file contents. Local audit export is offline
NDJSON/JSON and never mutates the log.

**Status:** Verified-with-file

**Evidence:** `docs/OBSERVABILITY.md` §1–§4; `src/observability/budget.ts`;
`src/observability/ledger.ts`; `src/observability/tracer.ts`;
`src/audit/export.ts`.

### Q13.2 — What control-plane metrics and SLO reporting exist?
**Answer.** `GET /metrics` and `GET /api/v1/metrics` expose Prometheus text
including `dirgha_http_requests_total`, `dirgha_http_errors_total` and
`dirgha_http_request_duration_seconds`. `GET /api/v1/observability/slo?workspaceId=…`
requires a viewer or higher in that workspace; without `workspaceId` it
returns a public aggregate without workspace quota/billing data. Top-level HTTP
request counts, error rate and availability are process-wide (and `status`
evaluates them); the workspace-scoped response also carries `workspaceMetrics`
for that workspace's authenticated/authorised HTTP traffic, attributed only
through the request guards (API token binding or verified workspace membership,
never raw paths/query/body). Per-workspace series are bounded (LRU workspace
cap and per-workspace latency window) and are not exposed on `/metrics`;
unauthenticated or unattributed requests are counted only in process totals.
Latency quantiles cover only a bounded retained window that can be shorter than
`windowSeconds`; `null` means unknown and is never substituted with zero. No
live SLO deployment, dashboard or alerting record is in this repository; the
endpoint is a snapshot, not a tenant SLA report.

**Status:** Partial

**Evidence:** `docs/operations/SLO.md`; `docs/KNOWN-LIMITS.md`
"Observability and the SLO window";
`packages/control-plane/src/observability/metrics.ts`;
`packages/control-plane/src/observability/slo.ts`.

### Q13.3 — Is there SIEM/log shipping, monitoring or alerting integration?
**Answer.** No built-in SIEM shipping or structured log pipeline is documented
in this tree, and there is no monitoring/alerting integration, status page or
documented escalation path for a self-hosted outage; the operator owns
detection. `DIRGHA_CP_DEBUG=1` writes one stderr request line per call, is off
by default and is not for production. The pilot lifecycle event sink
(`DIRGHA_PILOT_EVENT_SINK`, default `stderr`, or `off`/file path) writes one
JSON line per transition with no contact field, free-text note or token; if the
sink write fails the event falls back to stderr and the lifecycle write still
succeeds. No OTLP/HTTP collector exporter is bundled; ship exported bundles and
offline span files through your own pipeline.

**Status:** Gap (SIEM shipping, monitoring/alerting, status page); Partial
(pilot event sink)

**Evidence:** `docs/security/QUESTIONNAIRE.md` row 9;
`docs/security/SOC2-GAP.md` — see `docs/security/SOC2-GAP.md` §2;
`docs/deploy/env.md`; `docs/pilot-operations.md` §1–§2;
`docs/OBSERVABILITY.md` §5.

### Q13.4 — What are the logging and audit durability limits?
**Answer.** Every executor permission decision appends a redacted,
length-capped JSONL entry to `~/.dirgha/audit/events.jsonl`; if that audit
append fails on an allow/ask decision, the executor fails closed
(`audit_unavailable`) and a deny stays deny. Guard decision-log/audit write
failure also downgrades allow/ask to deny (`guard.audit_unavailable`). A
TypeScript process crash can leave a stale ledger lock that fails closed until
an operator confirms no writer is active and removes it. Audit coverage is
limited to instrumented Dirgha paths; direct OS actions and third-party
behaviour are not recorded. A scheduled retention sweep covers expired
approvals, rotated audit exports, closed rate-limit windows, elapsed lockouts,
dead sessions/invites/share tokens, expired single-use rows, terminal
operational rows, terminal contact submissions, billing webhook dedupe rows,
the event replay stream and the cost ledger; traces, evidence bundles, scans,
run records, audit chains, billing orders, pilot records, users and policies
have no automatic retention/purge, and there is no built-in deletion-audit
log.

**Status:** Partial

**Evidence:** `docs/safety.md` "Permission rules, modes, and decision audit",
"The ledger", "Limits"; `docs/GUARD.md` §3;
`docs/privacy/DATA-RESIDENCY.md` §3; `docs/OBSERVABILITY.md` §5.

---

*Reviewer note: every status above is tied to a path in this repository. If a
status is gating for your pilot, re-read the cited path at the release you
deploy and ask the operator to confirm the deployment-specific choices
(region, enabled integrations, encryption, backups, retention, TLS ingress).
This page is not a certification, audit opinion or legal commitment.*
