# Known limits — Dirgha pilot scope

This page states plainly what the pilot does **not** cover. Anything not
listed here as covered by a proof-backed claim (checked by
`dirgha demo --check`) should be read as out of scope until a proof ID says
otherwise. [proof:G16.C7]

Last reviewed against the repository: 26 December 2026.

## Desktop RPC surface

All 96 methods the desktop calls are implemented by the app server. The
executable inventory (`python app_server/inventory_methods.py`, see
[`docs/PROTOCOL.md`](PROTOCOL.md)) measured on 2026-12-27:

- 138 quoted declared methods (plus the unquoted `initialize` / `shutdown`
  lifecycle methods),
- 96 detected called methods in non-test desktop sources,
- 108 implemented app-server methods,
- 0 detected called methods delegated to the pinned upstream app-server
  dispatcher,
- 0 detected called methods explicitly unsupported,
- 0 detected called methods missing a disposition,
- 0 undeclared dispositions and 0 overlapping dispositions.

The 38 Dirgha-local methods (including the 9 `marketplace/*` methods bridged by
`app_server/marketplace.py`) are artifact storage, browser proofs, plugins,
checkpoints, editor completion, `workflow/start`, the git panel/worktree reads,
Savvy, telemetry consent and the marketplace bridge. The 70 methods that used to delegate to the pinned upstream
app-server dispatcher are implemented in `app_server/rpc/` over the vendored
core services (`app_server/_upstream/core`), with local parameter validation,
error mapping and view rendering; `app_server/test_rpc_parity.py` checks them
against the pinned upstream dispatcher. Production `serve()` still uses the
upstream `ServiceHost` and `RpcPeer` for transport (notifications, retry policy,
timeouts, stable error data). Each AppServer owns a distinct upstream database
and explicit session store.

The vendored core services remain the state/execution engine for the
runtime-backed domains (projects, threads, turns, providers, skills, MCP,
automations, terminals, workflows). Moving those services into Dirgha-owned
code is the next parity step; the RPC surface itself is no longer delegated.

`enable_upstream=False` preserves the legacy local fallback: the 70
runtime-backed methods return `UNSUPPORTED_METHOD: <method> — not implemented by
the desktop app-server` with no result and no subsystem side effects. Unknown
methods return `-32601`.

The scan is deliberately conservative: it counts double-quoted two-segment
`ns/method` literals only, so three-segment calls such as `browser/proof/list`
and dynamic calls are a coverage floor, not a complete count. A zero gap count
proves disposition coverage, not full platform support. Native end-to-end status
and its exact scope are documented in
[`docs/release/desktop-native-e2e.md`](release/desktop-native-e2e.md).

The pilot pack (`dirgha demo --offline`) exercises the CLI governed path and
the canonical receipt layer, not the full desktop surface.

## Desktop notifications and tray

Notifications, the in-app center, quiet hours and the tray menu model are
implemented and tested in `desktop/src/features/notifications/`. The native
tray icon and OS notification plugin are **host capabilities the shell must
provide**: this web bundle talks to them only through injected bridges
(`window.__DIRGHA_DESKTOP__.notifications` / `.tray`). Without those bridges
the app falls back to the browser Notification API where it exists, and to the
in-app center everywhere else. No approval is ever auto-decided by a
notification. See [`docs/desktop-notifications.md`](desktop-notifications.md).

## Desktop terminal scope

The vendored upstream app-server terminal service supports Windows through a
real ConPTY backend (`pywinpty`). It preserves the upstream `terminal/*`
dispatcher contract, bounded UTF-8 output, activity leases, exit notifications,
and process-tree cleanup. POSIX continues to use the existing `pty` backend.
If `pywinpty` or ConPTY is unavailable, terminal creation fails closed.

The top-level `app_server/server.py` facade delegates `terminal/*` to this
implementation. Windows ConPTY and POSIX PTY lifecycles are covered by focused
integration tests, and the frozen Windows executable passed a packaged ConPTY
smoke. Release CI must retain that smoke.

## Command sandbox

On Linux the command sandbox uses bubblewrap (`bwrap`). The app-server probes
once at first use whether `bwrap` can actually create the mount and pid
namespaces it needs (`app_server/_upstream/core/harness/sandbox.py`,
`_bwrap_usable`); nested VMs and locked-down containers can deny this even
when the binary is installed. If the probe fails, commands run approval-first
without the command sandbox instead of every command failing, and the
degradation is logged. `app_server/test_sandbox_probe.py` pins the probe with
mocks and runs in CI (`.github/workflows/ci-heavy.yml`).

The probe is a heuristic with a five-second timeout, cached for the process
lifetime, and no test exercises a real `bwrap`. When namespaces are denied,
write-fencing comes from approvals, not from the sandbox.

## SCITT / DSSE profile scope

The pilot exports one receipt as a DSSE envelope
(`evidence/dsse-receipt.json`) that verifies offline against the pack key.
[proof:G16.C5] That is an evidence-envelope slice compatible with the SCITT
model. It is **not** a certified SCITT profile, and it does not claim
registry participation.

## High availability and multi-tenancy

The pilot scope is a single host (laptop, VPC instance or edge box run from
one stack lock). There is no HA claim and no failover claim. The supported
control-plane topology is one active SQLite writer; the decision and future HA
requirements are recorded in
[`docs/adr/0001-single-writer-sqlite.md`](adr/0001-single-writer-sqlite.md).
Multi-tenant authorization is covered by focused control-plane tests, not a
claim of complete tenant or data-residency certification. Running the pilot on
one host is the supported shape; anything larger needs the HA implementation
described in the ADR.

## Backup and restore

The control-plane backup is a SQLite snapshot bundle with a manifest, and the
restore drill is documented in
[`docs/operations/BACKUP-RESTORE-DRILL.md`](operations/BACKUP-RESTORE-DRILL.md)
(day-to-day procedure: `deploy/compose/BACKUP-RESTORE.md`).
`scripts/backup-restore-drill.mjs` (`npm run backup:drill`) automates steps
1-5: seed or stage a database, take a real bundle with
`scripts/backup-control-plane.mjs`, restore it with
`scripts/restore-control-plane.mjs` into a scratch directory, re-check
integrity, schema version, row counts and SHA256 against the manifest, then
start the real control-plane server against the restored database on an
ephemeral localhost port, require `/api/v1/health` to answer 200 with a valid
JSON body, and verify a restored signed evidence bundle through
`POST /api/v1/evidence/bundles/verify` using the restored workspace key. The
seeded mode creates a real Ed25519 keypair encrypted under a per-run test
master key and rejects a tampered copy of the same bundle, so the pass is
cryptographic rather than row equality. It reports measured durations and an
RTO (restore start to healthy), and deletes every scratch process and directory
on success and on failure.

What stays with an operator: the real master key and its custody (the drill's
key is a per-run test key), signing/decryption smoke tests against production
data, off-host copy and retention, workspace files, and a production-VM RTO
(the in-repo measurement is a lower bound on a scratch database). The drill is
scheduled weekly in `.github/workflows/backup-drill.yml` and can be dispatched
manually, but that schedule proves the scripts, not the production host.
Workspace files and the master key are not in the bundle, off-host copies and
retention are operator duties, and the bundle is plaintext SQLite that must be
protected like the database. A restore is not a failover path.

## Durable runs and crash recovery

`packages/control-plane/test/runner-crash-recovery.test.ts` now covers the
durable runner's lease-expiry path deterministically: a `DurableRunner`
against the durable-run store with an injected fake clock (no sleeps),
covering an abandoned lease, inline reclaim, checkpoint reuse and a completed
step that runs exactly once. `packages/control-plane/package.json` exposes it
as `test:runner`, and the `.github/workflows/ci-heavy.yml` `control-plane-runner-tests`
job runs `npm run test:runner` plus `test/slo.test.ts` and
`test/observability.test.ts` (commits `a56b6fcd`, `6d69af8d`).

`packages/control-plane/package.json` also exposes `test:security`, and the
`.github/workflows/ci-heavy.yml` `control-plane-security-tests` job runs it: approval
quorum and approver tickets (`approval-quorum.test.ts`,
`approval-quorum-ticket.test.ts`), session step-up and the injected step-up
verifier (`approval-step-up.test.ts`, `approval-stepup-verifier.test.ts`),
failed-login lockout (`auth-lockout.test.ts`), persisted rate limits
(`rate-limit-retention.test.ts`), retention coverage
(`retention-coverage.test.ts`), SIEM export (`siem-export.test.ts`), workspace
TTL purge (`retention-purge.test.ts`), key rotation and KMS custody
(`kms-rotation.test.ts`) and passkey sign-in (`passkey-login.test.ts`). Between
the two jobs sixteen security-critical files are gated, and
`scripts/__tests__/ci-control-plane-security-gate.test.mjs` fails if any of
them stops being run by a workflow.

The full `npm run test:control-plane` glob (112 `*.test.ts` files at the time
of writing) now runs in CI: the `.github/workflows/ci-heavy.yml`
`control-plane-full-suite` job is an 8-shard matrix driven by
`packages/control-plane/scripts/run-test-shards.mjs`, which enumerates
`test/**/*.test.ts`, sorts it stably and deals it round-robin, and
`scripts/__tests__/ci-control-plane-full-suite.test.mjs` fails if any file is
not covered by exactly one shard. Two limits remain. A shard whose checkout
has no built CLI (`dist/` plus the root dependencies) still makes the ACP,
demo and e2e slices skip with the machine-readable `needs_built_cli` reason,
which `test/skip-allowlist.test.ts` permits; and there is no chaos or
fault-injection test against a real process kill, and no multi-host failover:
recovery is lease expiry on one host with one SQLite writer.

## Enterprise integrations (ENT-INTEGRATIONS)

Implemented in the control plane and tested offline: SIEM export (webhook and
RFC 5424 syslog over TCP/UDP/TLS, JSON and CEF, HMAC-signed webhook, replay-safe
checkpoint, dead-letter queue and replay, and an SSRF destination allowlist),
per-workspace TTL retention/purge with legal hold, journaled batches, signed
deletion receipts chained by `previousReceiptDigest` (including a
restored-backup purge), optional post-commit `VACUUM` and WAL truncation,
versioned workspace signing keys with rotation and revocation, KMS/HSM envelope
custody of the master key (AWS KMS JSON 1.1 with SigV4) and passkey sign-in
(WebAuthn ES256, email-bound or discoverable, lockout, recovery and revocation).

Limits that remain: SIEM delivery is at-least-once (receivers deduplicate on
`id`/`sequence`), redaction is key-pattern based rather than content
classification, and TLS syslog is implemented but not exercised by a CI
integration test (TCP, UDP and HTTP are). The export checkpoint is a monotonic
per-workspace `seq` (not a rowid), so a purge cannot stall it; events an enabled
sink has not exported yet are skipped by the event retention sweep, so the
`events` table can grow during an outage longer than `DIRGHA_RETENTION_EVENT_DAYS`
until the sink catches up. Dead letters are capped at 500 rows per workspace
(oldest dropped); `POST …/siem/test` events are out-of-band (`sequence: 0`,
`prevDigest: null`). SIEM destinations are loopback/private/link-local/reserved
blocked by default and public destinations require HTTPS or TLS; hostnames are
resolved and checked before every delivery and delivery connects only to those
validated addresses (webhook redirects are never followed), so a DNS answer
that changes to an internal address is refused and the checkpoint is held. The
TTL purge covers
`traces`, `evidence_bundles`, `run_records` (with cascaded
`run_shares`/`run_comments` counted and journaled), `scans` and
`desktop_evidence`; append-only audit chains, billing, pilot records, users and
policies are not removed by it, and there is still no
`DELETE /api/v1/workspaces/:id`. Default retention values are display-only
until a policy is stored — the scheduler only purges workspaces with a stored
policy — and the purge's `source` field is caller-supplied and signed as
claimed. Deletion receipts verify against the workspace's key history
(active, retired and revoked versions); an unsigned receipt is refused when a
key existed at purge time (a key minted later does not invalidate an earlier
digest-only receipt), a keyed workspace purge that cannot sign rolls back
instead of committing an unsigned receipt, and receipts chain in append order.
The unsigned-receipt check compares the key creation time with the purge time
and is defense in depth inside the database trust boundary; an attacker who can
rewrite the `workspace_keys` table can defeat it. `VACUUM` runs after the purge
transaction commits (SQLite refuses it inside a transaction) and is opt-in per
purge; every purge truncates the WAL with `PRAGMA wal_checkpoint(TRUNCATE)`.
KMS custody is envelope encryption only — the workspace Ed25519 key is
unwrapped in process memory and there is no remote asymmetric signing where the
key never leaves the HSM; the KMS client is tested against a local fake KMS over
HTTP, not a live cloud account; running with the KMS provider set but no
wrapped ciphertext requires `DIRGHA_KMS_ALLOW_PLAINTEXT=1` and the banner says
plaintext env. Master-key rotation re-wraps every sealed secret table in one
transaction. Passkeys are ES256 only with `fmt: "none"` attestation (never
validated), there is no cross-browser CI test, `login/options` is rate-limited
to 60 requests per minute per IP, and its `allowCredentials` list reveals
whether an email has passkeys. Not in this change: outbound SCIM, RFC 3161 TSA
timestamps, ticketing/ITSM connectors, signed desktop installers and the Rust
SBOM.

## Observability and the SLO window

The SLO snapshot window is measured, not guessed: the control-plane metrics
registry records `startedAt`, and `windowSeconds` is derived from it
(`packages/control-plane/src/observability/metrics.ts`,
`packages/control-plane/src/observability/slo.ts`). The `window_unknown`
reason code is gone, and `packages/control-plane/test/slo.test.ts` asserts it
is never emitted. `null` still means unknown and is never substituted with
zero ([`docs/operations/SLO.md`](operations/SLO.md)).

What remains: top-level HTTP request counts, error rate and availability are
process-wide (and `status` evaluates them); the workspace-scoped response adds
`workspaceMetrics` for authenticated/authorised requests, but per-workspace
series are bounded (LRU cap and per-workspace latency cap) and absent for
unauthenticated or unattributed requests, and they are not exposed on `/metrics`;
latency quantiles cover the bounded retained window, which can be shorter than
`windowSeconds`. The repository ships a synthetic probe and burn-rate alert
script (`scripts/slo-synthetic.mjs`), a static status-page generator
(`scripts/status-page.mjs`) and a 30-day burn simulator
(`scripts/slo-burn-simulate.mjs`), but no hosted probe deployment, hosted
status page or live alerting record is in this repository; the scheduled
workflow skips until `DIRGHA_SYNTHETIC_ENABLED` is set. The endpoint is a
snapshot, not a tenant SLA report.

## Runtime conversion to Rust

[`docs/architecture/RUST-CONVERSION.md`](architecture/RUST-CONVERSION.md)
(commit `7e220f13`) is a phase-1 **plan** for moving hot runtime primitives to
Rust, grounded in the current boundary map. The runtime boundary it describes
is unchanged: a Python sidecar owns the desktop runtime and a TypeScript
kernel owns the CLI/TUI runtime, while the Rust crates exist mostly as
parallel implementations and host/MCP tools. Planned artifacts in that
document are marked planned; this section records that no hot-path conversion
has shipped, so the two-runtime shape (and its duplicated policy/approval
implementations) remains.

The Rust `lokahi-gate` and the TypeScript safety adapter share decision
vectors: `crates/lokahi-gate/tests/parity_vectors.rs` runs
`tests/fixtures/parity-vectors.json` against both the native decision surface
and the C-ABI shape the TypeScript adapter injects (`7e220f13`). Its own scope
note excludes S2 signature verification, the Rule-14 clock and the audit
ledger, so parity is proven for the content-rule decisions only.

## Host transport

`dirgha-hostd` binds `127.0.0.1` and nothing else ([`docs/host-exec.md`](host-exec.md)).
This slice has no remote transport, relay deployment, reconnect or queueing,
key rotation or revocation; one action runs at a time, and a dropped connection
exits the daemon for the operator to restart. There is no mesh, discovery, peer
registry, NAT traversal, fleet scheduler or cluster transport. Off-machine
transport is not deployed.

## Browser, voice and computer use

- **Browser:** the browser tool is headless, one page per process, and needs
  Playwright browsers installed; it is not a visible or multi-tab browser
  ([`docs/product/AGENT-GUIDE.md`](product/AGENT-GUIDE.md)).
- **Voice:** voice is one-shot transcription, not a realtime conversation.
  [`docs/voice-spike.md`](voice-spike.md) describes a spike that ships no
  provider integration, captures no audio and claims no realtime latency.
- **Computer use:** the Savvy module is separate and opt-in, disabled by
  default. Its engine default adapter is dry-run (actions are gated and
  receipted but not dispatched) and screenshot capture fails closed with
  `screenshot_unsupported`. No native desktop-control tool ships enabled by
  default ([`docs/computer-use-spike.md`](computer-use-spike.md),
  [`docs/savvy/SURFACES.md`](savvy/SURFACES.md)).

## Robotics

Robotics coverage in this slice is a CPU-simulation refusal check only: a
proposed action is refused or escalated before execution, and the decision
is recorded. There is no hardware safety claim and no teleoperation claim.
No robot hardware is driven by the demo.

## Payments

The pilot pack contains no payment action and no funds move. Payment
settlement remains local/test-only behind its own gate; the demo proves
policy, approval and evidence, not settlement.

## Compliance wording

Dirgha produces evidence a customer's auditor can check offline:
[proof:G16.C3] a tampered bundle fails verification and names the field.
[proof:G16.C4] Dirgha is not the auditor and does not certify anyone's
compliance; a valid receipt proves what was decided and recorded, not that a
decision was wise.

Dirgha is pre-audit: SOC 2 Type I and II, ISO 27001 and an independent
penetration test are roadmap items, not obtained, and this page does not claim
any certification. The control-family gap reading is in
[`docs/security/SOC2-GAP.md`](security/SOC2-GAP.md). The security answer pack
([`docs/security/SECURITY-QUESTIONNAIRE.md`](security/SECURITY-QUESTIONNAIRE.md),
commit `bdea9998`) is reviewer-facing evidence with verified/partial/gap
statuses per answer - it is not an audit, a certification or an independent
assessment.

## Performance

Budgets are measured on named hardware with published raw samples. The demo
is timed on the host it runs on (see the pilot transcript); there is no
universal SLA behind these numbers.

Memory is a known miss, not a met budget: `desktop/evidence/perf/README.md`
records roughly 471 MB idle and 520–576 MB active on the 21 Dec host against
targets of 250 MB idle / 350 MB active. A 25 Dec re-measurement on the dock
device (hosted-gate launch, stdio stub sidecar excluded, WebKitGTK 2.54.5)
measured 193.9–207.3 MB idle after skipping GL probing on X11 hosts without a
DRM render node (`desktop/src-tauri/src/lib.rs`), down from 235.1 MB on the same
harness; WebKitGTK 2.52 (Ubuntu 26.04) keeps EGL and disables accelerated
compositing instead because 2.52 aborts the web process when EGL is
unavailable. The full tree with the Python sidecar was 286.6 MB there, so the
full-session idle target is still unmet and the active state was not
re-measured.
`scripts/soak-memory.mjs` can sample the desktop process tree for drift, but CI
runs only its `--self-test` (`.github/workflows/ci-heavy.yml` `smoke-scripts`) and no
soak report is committed. The memory ratchet
(`desktop/scripts/check-memory-budget.mjs`) runs on hosted `ubuntu-latest` in
`.github/workflows/desktop-memory.yml`, which builds the binary, launches it
under `xvfb-run` with the stdio stub sidecar and measures the live tree; it
fails regressions past the recorded baseline (471/576 MB +10%), not the
250/350 MB targets. The targets themselves stay ungated, and a hosted
measurement (stub sidecar, software rendering) is a floor on the recorded
baseline rather than the same tree.

## Evaluation and benchmarks

The eval harness is a foundation for benchmark adapters, not a benchmark
result: the SWE-Bench Lite and Terminal-Bench loaders exist behind an injected
executor, harness modules fetch no datasets and open no sockets, and no
benchmark numbers are claimed ([`docs/eval-harness.md`](eval-harness.md)).
[`docs/eval-ci.md`](eval-ci.md) gates regressions with a deterministic fixture
executor, not a model, so it proves the comparison and gate logic, not model
quality; the seven committed suites under `datasets/eval/` (including
`governed-workflows.json`) are part of that deterministic gating. Safety-path
micro-benchmarks are single-host snapshots: the committed baseline was
measured on a different Linux host from CI, and the regression gate
(`scripts/check-bench-regression.mjs`) only fails above 2.0× p50 / 3.0× p95
when the absolute delta also clears a 25 µs / 100 µs noise floor
(`--min-p50-delta-us` / `--min-p95-delta-us`, commit `2c6a2109`). It therefore
catches order-of-magnitude regressions, not small drift
([`docs/validation/benchmarks/README.md`](validation/benchmarks/README.md)).

## Persisted memory read gate

Memory notes, ledger digests/tails and persisted session/compaction reads are
redacted and scanned before they can be replayed into a prompt
(`src/context/memory-content-guard.ts`, `src/context/session-read-gate.ts`).
The detector is the shipped heuristic skill scanner: it catches known
instruction patterns, not every possible injection, and it is not a proof that
content is safe. The gate runs at API/CLI boundaries, not at the filesystem,
and explicit `...Trusted` helpers bypass it for internal callers.
It is a read filter: a withheld entry is never deleted or rewritten, and
`reconcile()` still mirrors raw JSONL into SQLite. Gated reads return redacted
content, so a default export is not byte-lossless; `--no-redact` is the
explicit private-archive opt-out. The full surface list is in
[`docs/REPLAY-EVALS-MEMORY.md`](REPLAY-EVALS-MEMORY.md); the operator workflow
is in [`docs/CLI-MEMORY-SKILLS.md`](CLI-MEMORY-SKILLS.md).

## Desktop accessibility

Keyboard and ARIA fixes in the desktop UI now span S7–S11:

- Icon-only buttons have a 24×24 CSS px floor
  (`desktop/src/styles/tokens.css`, `--target-size-min`). The rule is
  CSS-only: `design/tokens.json` does not carry the token yet, no test or
  browser measurement asserts the floor, and text-labelled buttons, selects
  and inputs are intentionally outside the selector.
- The settings rail becomes a horizontal scrollable strip at ≤560 px
  (`desktop/src/features/settings/SettingsDialog.module.css`), and the
  eleven-tab inspector strip scrolls horizontally with an edge fade, a
  `prefers-reduced-motion` override, and a selected-tab reveal
  (`desktop/src/features/inspector/Inspector.module.css`,
  `desktop/src/features/inspector/Inspector.tsx`).
- The LSP symbol picker uses ARIA tabs with a roving tabindex (arrow/Home/End
  on the source tabs) and a listbox with arrow/Home/End and
  `aria-activedescendant` (`desktop/src/features/lsp/LspSymbolPicker.tsx`,
  tests in `desktop/src/features/lsp/__tests__/LspOverlay.test.tsx`, S9
  `d5d547b7`).
- Sidebar actions (New thread, Command palette, Settings) expose
  `aria-keyshortcuts` resolved from the live binding registry, so a remap is
  reflected in the attribute (`desktop/src/features/navigation/DesktopSidebar.tsx`
  + test, S9 `cc5e59ba`). Five production attributes exist in total, counting
  the two Inspector ones; palette rows and menu triggers still have none.
- Mobile approval-sheet buttons declare a 48px minimum height
  (`mobile/src/approvals/sheet.ts`, asserted by
  `mobile/src/approvals/sheet-states.test.ts`, S10 `46ae4cd0`) - a CSS
  assertion, not a device measurement.

These are unit and CSS-text checks, not a browser-rendered keyboard or
target-size audit: `SettingsDialog.test.tsx` asserts the CSS text, and no
dedicated test asserts the inspector reveal. No axe JSON is committed for the
desktop or the web console. `docs/experience/A11Y-AXE-PLAN.md` is the plan and
`desktop/src/features/__tests__/a11y-semantics.test.tsx` is dependency-free
role/name coverage, not an axe sweep; `desktop/package.json` has no axe
library. `docs/experience/HIG-CHECKLIST.md` inventories macOS/Windows
platform conventions but records that no HIG review was performed (no macOS or
Windows host was available), and the native smoke is Linux-only
(`docs/release/desktop-native-e2e.md`).

## Desktop release signing

The desktop installer pipeline (`.github/workflows/desktop-release.yml`)
now fails closed for production tags: a `desktop-v*` tag build validates the
platform signing credentials (`desktop/scripts/validate-release-environment.py`)
before building, always builds the Python app-server sidecar, and verifies the
finished installers — including the packaged sidecar, signatures and (on macOS)
notarization — with `desktop/scripts/verify-release-bundle.py` before
`SHA256SUMS.txt` is attached. Releases stay drafts; promotion is manual
(`gh release edit <tag> --draft=false`).

No paid certificates are required for the **unsigned preview release**:
`desktop-preview-v*` tags run `validate-release-environment.py --preview`,
which requires only the Tauri updater signing key and skips the platform
certificate credentials. The installers are unsigned (Windows SmartScreen →
More info → Run anyway; macOS right-click → Open or
`xattr -d com.apple.quarantine`), while `release-manifest.json`,
`latest.json`, `SHA256SUMS.txt` and GitHub build provenance attestations let
users verify every download. An explicit manual dispatch with
`allow_unsigned_draft: true` remains the smoke-only unsigned draft path whose
artifacts are not for distribution. Full details: `desktop/README.md` and
`docs/desktop/RELEASE.md`.

**Signed desktop installers are not yet proven.** No credentialed tag run has
succeeded end-to-end, so no signed/notarized installer has been produced.
Remaining blockers before that claim can be made: `.deb` is excluded until
Debian signing and verification are wired; Linux AppImage signing has not been
exercised on a credentialed runner; macOS notarization has not been exercised.
The workflow now imports the Windows PFX and generates/validates the updater
overlay, but those paths also need a credentialed tag run to prove them. Do not
claim desktop signing or notarization works
until a credentialed tag run succeeds and its bundles verify.

The Linux AppImage launcher exports launcher-scoped variables (`PATH`,
`LD_LIBRARY_PATH`, `GTK_*`, `GDK_PIXBUF_MODULE_FILE`, `GSETTINGS_SCHEMA_DIR`,
`GI_TYPELIB_PATH`, `GIO_MODULE_DIR`) that point into the mounted
`squashfs-root` and break host tools the sidecar spawns. The Tauri host strips
those, plus `PYTHONHOME`/`PYTHONPATH`/`PYTHONSTARTUP`, before spawning the
sidecar (`desktop/src-tauri/src/sidecar.rs`, `scrub_launcher_env`), mirroring
`app_server/env_scrub.py`; `app_server/test_env_scrub.py` runs in CI. That
fixes environment leakage, not signing: the AppImage signing path is still
unproven.

The Linux AppImage needs FUSE 2 (`fusermount` from `libfuse2`; on Debian 13
trixie the package is `libfuse2t64`) to mount itself; without it, run the
AppImage with `--appimage-extract-and-run`. The app-server state directory
resolves to the per-user data directory
(`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state`) rather than the
process cwd (`app_server/state_dir.py`), so the sidecar starts from the
read-only AppImage mount and state persists across launches.

The release SBOM covers the locked desktop npm dependency graph only. Rust
crate SBOMs are not generated (no `cargo-cyclonedx` on the runner), so the
Rust/Tauri dependency set remains a supply-chain gap
([`docs/desktop/RELEASE.md`](desktop/RELEASE.md)).

## Demo signing key

Pilot-pack receipts are signed with a deterministic demo key derived from a
public label. It signs demo receipts only and is not a secret; it proves the
integrity of the demo run, not an operator identity. Production deployments
sign with per-host or per-organisation keys via `dirgha evidence`.
