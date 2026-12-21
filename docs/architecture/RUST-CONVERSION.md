# Rust conversion — phase-1 plan for hot runtime primitives

**Date:** 21 December 2026 · **Scope:** as-built plan grounded in this worktree.
Every existing path cited below was checked in this worktree; planned artifacts are
marked **planned** and shown in fenced blocks so they are not mistaken for shipped files.
Numbers come from the cited evidence, not estimates. This is an internal engineering plan,
not a public capability claim.

## 1. Current boundary map

The product runs as two separate brains behind one wire contract: a **Python sidecar**
owns the desktop runtime, while a **TypeScript kernel** owns the CLI/TUI runtime. The
Rust crates exist and ship, but mostly as parallel implementations and host/MCP tools,
not as the desktop sidecar's runtime. The 128-method / 25-notification `dirgha.rpc` 1.0
contract is shared by both (`protocol/app-server.schema.json`,
[`STACK-TAXONOMY.md`](STACK-TAXONOMY.md) §3–4).

| Layer | What runs today | Where |
|---|---|---|
| Tauri shell | React UI + Rust host. `rpc_request` forwards JSON-RPC to the sidecar over stdio; also exposes `agent_cli`, `science_runs_*`, `sidecar_status`/`sidecar_restart`, diagnostics, LSP, SSO. `RpcBridge` owns launch resolution, timeouts/retry policy from `initialize`, env scrubbing and crash handling. | `desktop/src-tauri/src/lib.rs`, `desktop/src-tauri/src/sidecar.rs` |
| Python sidecar | Frozen onedir PyInstaller bundle named `deepcode-app-server` (resolved from `DEEPCODE_APP_SERVER_PATH`, Tauri resource `app-server/`, or a debug source virtualenv). Production default `enable_upstream=True`: **70** methods plus `initialize`/`shutdown` delegate to the pinned upstream runtime; **24** local override/extended handlers (artifacts, browser proofs, plugins, checkpoints, editor completion, git hunk/worktree/branch/PR, savvy, telemetry consent, workflow/start) stay in `AppServer`. | `app_server/server.py`, `app_server/upstream.py`, `desktop/scripts/build-sidecar.py`, `desktop/scripts/prepare-sidecar.mjs` |
| Sidecar state | Pinned upstream application with SQLite at `.dirgha/deepcode.sqlite3` and JSONL sessions under `deepcode-home/sessions`; single-writer SQLite on one host (`docs/KNOWN-LIMITS.md`). | `app_server/_upstream/app_server/connection.py`, `app_server/_upstream/core/persistence/database.py`, `app_server/_upstream/core/sessions/store.py` |
| Sidecar ↔ Rust bridge | `KernelClient` can spawn `dirgha-native-host --mcp` over stdio JSON-RPC and call `tools/call` (currently used by `WorkflowRunner` for `dirgha_gate_check`), falling back to the local renderer when the binary is absent. `main()` also scrubs AppImage launcher env before serving. | `app_server/kernel.py`, `app_server/workflow.py`, `app_server/env_scrub.py`, `app_server/server.py` |
| TypeScript kernel | Separate agent loop / goal loop / action pipeline / event stream and SSE provider adapters used by CLI/TUI surfaces. | `src/kernel/agent-loop.ts`, `src/kernel/goal-loop.ts`, `src/kernel/action-pipeline.ts`, `src/kernel/event-stream.ts`, `src/providers/http.ts` |
| Governance today | Two runtimes, two policy/approval implementations: TS `src/safety/policy.ts` + WASM `lokahi-gate` + TS approvals JSONL store + TS receipts chain; Python upstream `execution_security_policy.py` + `harness/policy.py` + SQLite `ApprovalService`. Rust has the `lokahi-gate` WASM gate and host receipt ledger. | `src/safety/policy.ts`, `src/approvals/model.ts`, `src/receipts/chain.ts`, `app_server/_upstream/core/application/execution_security_policy.py`, `app_server/_upstream/core/application/approval_service.py`, `crates/lokahi-gate/src/lib.rs`, `crates/dirgha-hostd/src/lib.rs` |
| Rust workspace | 13 crates: `dirgha-core` (core types, host receipt chain, segment anchors), `lokahi-gate` (safety gate + audit ledger, WASM C-ABI), `arniko-audit` (scanner/SARIF/VEX), `memory-mgp` (memory/vault/trace), `llm-router` (non-streaming provider cascade + PrivacyFlow masking), `agent-loop` (bounded turn stepper + session event log), `flywheel-engine`, `dtrack-rs`, `native-host` (stdio MCP daemon + CLI), `dirgha-cluster`, `dirgha-hostd` (loopback action execution + receipt ledger), `dirgha-channel`, `dirgha-relay`. | `Cargo.toml`, `crates/*/Cargo.toml`, `crates/native-host/src/main.rs`, `crates/dirgha-core/src/host.rs` |
| CI | Existing `rust` job runs `cargo test --workspace` on Ubuntu/Windows/macOS and builds `native-host` release; `wasm` job builds `lokahi_gate.wasm`; `app-server-python` job runs `app_server.test_env_scrub` and `app_server.test_sandbox_probe`; desktop native e2e is a separate workflow. | `.github/workflows/ci.yml`, `.github/workflows/desktop-native.yml` |

### Measured memory baseline (single Linux host, 21 Dec 2026)

From [`desktop/evidence/perf/README.md`](../../desktop/evidence/perf/README.md):

| State | Total | Sidecar (`deepcode-app-server`) | Tauri binary | WebKit processes |
|---|---|---|---|---|
| Idle session | ~471 MB | **86 MB** | 148 MB | WebKitWebProcess 188 MB, WebKitNetworkProcess 49 MB |
| Active model session | ~520–576 MB | **105–112 MB** | 150–167 MB | WebKitWebProcess 225–248 MB, WebKitNetworkProcess 39–49 MB |

The same evidence records idle CPU ~0% (memory-bound, not CPU-bound) and states plainly
that these are single-session numbers, not a bound. Budget targets are idle ≤250 MB and
active ≤350 MB; they are targets, not current results, and the memory gate is not yet
wired into CI.

## 2. Candidate primitives, ranked by readiness and leverage

"Readiness" means: does a tested Rust implementation exist for the same semantics, and
is the current behaviour pinned by tests/vectors? "Leverage" means: how often the path
runs and how much sidecar/runtime surface it could eventually remove. A crate existing is
not the same as the desktop runtime using it.

| Rank | Primitive | Existing Rust target(s) | Current owner(s) | Readiness | Leverage |
|---|---|---|---|---|---|
| 1 | **Sandbox / exec env** | `dirgha-core` (shared env policy), `native-host` (stdio surface), `desktop/src-tauri/src/sidecar.rs` (existing Rust twin). Sandbox backends would later target `dirgha-hostd` / `lokahi-gate`. | Launcher env scrub is duplicated in Rust (`desktop/src-tauri/src/sidecar.rs` `scrub_launcher_env_with`, with tests) and Python (`app_server/env_scrub.py`, tests in `app_server/test_env_scrub.py`). Sandboxing lives in TS `src/safety/sandbox/` and Python `app_server/_upstream/core/harness/sandbox.py`; `dirgha-hostd` honestly declares `CONTAINMENT_NONE`. | **Env scrub: mature** (two tested implementations, exact rule set). **Full sandbox: not mature in Rust** (no Rust bwrap/Seatbelt/Landlock/Windows backend crate). | Medium: runs at every sidecar launch and every child spawn; small code, but creates the Rust↔Python seam. |
| 2 | **Policy decision** | `lokahi-gate` (gate + signed audit ledger + WASM C-ABI), `native-host` (`dirgha_gate_check` tool already exists). | Rust gate is consumed by TS via `extensions/firefox-mv3/lokahi_gate.wasm` (`src/safety/policy.ts` `evaluateLokahiGateSync`) and has 39 unit tests in `crates/lokahi-gate/src/lib.rs`. Desktop policy is still Python: `execution_security_policy.py`, `harness/policy.py`, `harness/permissions.py`, `harness/exec_policy.py`, `harness/command_guard.py`; TS rules live in `src/safety/permission-rules.ts`. | **Gate mature; policy decision not unified.** Rust gate and Python permission engine are different rule systems with different inputs. | High: evaluated before every tool call; needed for the "one approval model" goal. |
| 3 | **Receipt chain / ledger** | `dirgha-core` (receipt chain `dirgha.host.receipt/v1`, segment anchors), `dirgha-hostd` (append-only fsynced ledger), `native-host`. | TS `src/receipts/` is mature for `dirgha.receipt/v1` with chain, Merkle checkpoints, trust store and frozen vectors (`src/receipts/vectors/receipts-v1.json`, `src/receipts/__tests__/vectors.test.ts`). Rust verifies its own `dirgha.host.receipt/v1` schema (`crates/dirgha-core/src/host.rs`). | **Mature separately, not unified.** Different schemas, no cross-language parity vectors, and no RFC 8785 JCS module in the Rust workspace. | Medium-high: offline verification without Node/Python and one chain across surfaces. |
| 4 | **Approvals state** | `lokahi-gate` (S2 approval tickets/grants, `GrantStore`), `dirgha-core` types. No Rust runtime approval store. | TS `src/approvals/model.ts` + `src/approvals/store.ts` (JSONL hash-chained queue, statuses `pending/approved/denied/expired/cancelled`). Python upstream `domain/approval.py` + `application/approval_service.py` (SQLite, statuses `pending/approved_once/approved_session/denied/cancelled/expired`; desktop `approval/respond` delegates upstream). | **Not mature.** Two divergent state machines and persistence formats; Rust covers S2 gate tickets, not the runtime queue. | High for the unified-approvals goal, but requires model unification first. |
| 5 | **Session / turn store** | `agent-loop` (bounded turn stepper + `SessionEvent` log, only referenced by `crates/native-host/Cargo.toml`), `dirgha-core`. Root `Cargo.toml` declares no SQLite dependency. | Python upstream SQLite single-writer (`persistence/database.py`, `migrations.py`, `execution_repository.py`, `thread_repository.py`) plus JSONL session store (`sessions/store.py`); TS kernel has its own event stream and goal state (`src/kernel/event-stream.ts`, `src/kernel/goal-loop.ts`). | **Not mature.** Rust `agent-loop` is a standalone stepper, not the desktop store; schema/migrations are Python-only. | Very high (hot writes, largest runtime surface) and highest risk. |
| 6 | **Provider streaming** | `llm-router` (+ `agent-loop`). | TS `src/providers/http.ts` (`streamSSE`) and provider adapters; Python upstream `providers/openai_compat.py`, `providers/anthropic.py` with idle timeout; OAuth/credentials/catalogue also Python/TS. Rust `llm-router` dispatches non-streaming HTTP chat (`"stream": false` in `crates/llm-router/src/lib.rs`) plus PrivacyFlow masking and cascade selection. | **Not mature.** No Rust SSE streaming adapter or provider parity corpus. | High (hot per turn), but the largest surface: catalogues, OAuth, retries, tool-call streaming, compat quirks. |

**Reading the ranking honestly:** #1 is first because its semantics are already frozen by
two implementations and their tests, so a parity harness can prove equivalence before any
behaviour moves. #2 and #3 have more leverage but need contract work first. #4–#6 should
not be started until the parity/flag/packaging seam from #1 exists.

## 3. Phase-1 concrete slice: exec environment scrub

### What moves

Move the **launcher environment scrub** rules into a single Rust implementation in the
existing `dirgha-core` crate (new module, re-exported), and let the Python sidecar call
that implementation through the existing `native-host` binary instead of its local
`app_server/env_scrub.py` logic. This is the smallest hot-path primitive with a
ready-made test corpus and a real latent drift bug.

Why this slice and not a larger one:

- `desktop/src-tauri/src/sidecar.rs` already states the Rust function "Mirrors
  `app_server/env_scrub.py` so the host and the service agree on what a clean environment
  is" — the duplicate is acknowledged in code.
- Both sides already have tests (`sidecar.rs` tests and `app_server/test_env_scrub.py`),
  so parity fixtures can be derived from existing cases rather than invented.
- The scrub runs on the startup path (`app_server/server.py` `main()` and `sidecar.rs`
  before spawn) and removes interpreter/AppImage variables before child tools inherit them.
- It is pure and idempotent: no database, no RPC method, no state migration.

**Scope limit:** phase 1 covers launcher/AppImage scrub only. Credential-shaped child env
sanitization (`app_server/_upstream/core/harness/env_sanitize.py`) is a separate, larger
rule set and is explicitly not in phase 1.

### Interface

Add a one-shot CLI subcommand to the existing `native-host` binary (alongside `audit`,
`scan-repo`, `--mcp` in `crates/native-host/src/main.rs`), plus a Rust module in
`dirgha-core` that owns the logic and unit tests. The CLI is a pure JSON transform so it
is testable from Rust, Python and shell without a long-lived process.

Contract (`dirgha.exec-env/v1`, planned):

```text
$ dirgha-native-host scrub-env
stdin:
{
  "schema": "dirgha.exec-env/v1",
  "appdir": "/tmp/.mount_Dirgha123",
  "pathSeparator": ":",
  "env": { "PATH": "...", "PYTHONHOME": "...", "...": "..." }
}
stdout:
{
  "schema": "dirgha.exec-env/v1",
  "remove": ["PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "GTK_PATH"],
  "set": { "PATH": "/usr/bin:/bin", "LD_LIBRARY_PATH": "/usr/lib/x86_64-linux-gnu" }
}
```

Semantics, matching the current pair with one deliberate fix:

1. Always remove `PYTHONHOME`, `PYTHONPATH`, `PYTHONSTARTUP`.
2. For `PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`: split on the supplied path separator
   (`:` POSIX, `;` Windows), drop empty entries and AppImage-scoped entries, then:
   remove the variable if nothing remains; set it only when the filtered value differs
   from the input; leave it untouched (not in the delta) when unchanged, preserving the
   existing Tauri "unchanged host values stay inherited" behaviour.
3. For the eight AppImage-scoped GTK/GLib variables (`GTK_DATA_PREFIX`, `GTK_EXE_PREFIX`,
   `GTK_PATH`, `GTK_IM_MODULE_FILE`, `GDK_PIXBUF_MODULE_FILE`, `GSETTINGS_SCHEMA_DIR`,
   `GI_TYPELIB_PATH`, `GIO_MODULE_DIR`): remove only when non-empty and AppImage-scoped.
4. An entry is AppImage-scoped when it contains `squashfs-root`, contains `/.mount_`,
   equals `appdir` after trimming trailing `/`, or starts with `appdir` followed by `/`.
5. Output arrays/keys are sorted; malformed JSON or wrong `schema` exits non-zero and
   writes nothing, so callers apply either a complete delta or none.

**Deliberate parity fix:** Python `_in_appimage` currently uses
`os.path.abspath(value).startswith(os.path.abspath(appdir))` without a separator boundary,
while Rust checks exact equality or `appdir` + `/`. For `appdir=/tmp/app.AppDir` and a
sibling `/tmp/app.AppDir2/bin`, Python treats the sibling as bundled and Rust keeps it.
Phase 1 adopts the Rust boundary-exact behaviour and updates the Python fallback to match;
a parity fixture pins this case.

### Consumer wiring

- `app_server/env_scrub.py`: add a native path controlled by the flag below. Resolve
  `dirgha-native-host` the same way `app_server/kernel.py` does (PATH or repo release
  build), run `scrub-env` once with the current environment, apply `remove`/`set` to
  `os.environ`; on flag off, missing binary, non-zero exit or invalid output, run the
  existing local function and emit a single diagnostic line. The frozen sidecar has no
  `dirgha-native-host` bundled today (neither `desktop/scripts/build-sidecar.py` nor
  `desktop/scripts/prepare-sidecar.mjs` references it), so packaging is part of this
  slice, not an assumption.
- `desktop/src-tauri/src/sidecar.rs`: keep its existing Rust implementation for phase 1
  (it is already Rust and runs before spawn), but add a fixture-driven test so the Tauri
  path is proven equal to the new crate. The Tauri crate is its own workspace
  (`desktop/src-tauri/Cargo.toml` has `[workspace]`), so making it depend on `dirgha-core`
  directly is deferred to avoid pulling the crate graph into the desktop build in phase 1.

### Parity tests

Shared fixture (planned) consumed by all three implementations:

```text
fixtures/exec-env/launcher-scrub-v1.json   # schema, cases, expected {remove,set}
crates/dirgha-core/tests/exec_env_parity.rs  # reads fixture
desktop/src-tauri/src/sidecar.rs tests       # reads fixture (or copies generated cases)
app_server/test_env_scrub.py                 # reads same fixture
```

Cases derived from the existing tests in `sidecar.rs` and `app_server/test_env_scrub.py`:

- bundled AppImage entries stripped from `PATH`/`LD_LIBRARY_PATH`/`XDG_DATA_DIRS`, host
  entries kept, unchanged values omitted from `set`;
- path-list variables removed when every entry is bundled;
- no AppImage: path-list variables untouched, but interpreter variables still removed;
- `appdir` boundary: `/tmp/app.AppDir` matched, `/tmp/app-other` and `/tmp/app.AppDir2`
  kept (the divergence case above);
- empty values ignored; `pathSeparator` respected for POSIX and Windows cases;
- invalid schema/malformed input rejected without output.

### CI rust job

The Rust job already exists in `.github/workflows/ci.yml` (`rust`, matrix
Ubuntu/Windows/macOS) and runs `cargo test --workspace` plus
`cargo build --release -p native-host`. Phase 1 adds:

- the fixture-driven parity test to `dirgha-core`, which `cargo test --workspace` already
  executes on all three OSes; add a named step (`cargo test -p dirgha-core exec_env`) only
  if failure legibility is needed;
- the Python fixture parity in the existing `app-server-python` job, which already runs
  `python -m unittest app_server.test_env_scrub app_server.test_sandbox_probe -v`;
- a packaging check that the built `dirgha-native-host` binary is present in the packaged
  sidecar bundle when the flag is enabled, or that the fallback path is taken when absent.

No new workflow is required for the Rust gate.

### Risks and mitigations

| Risk | Concrete exposure here | Mitigation |
|---|---|---|
| **Two implementations / contract drift** | Three copies exist during phase 1 (new `dirgha-core` module, existing `sidecar.rs`, Python fallback). The prefix-boundary divergence is already latent. | One shared fixture, schema tag `dirgha.exec-env/v1`, fail-closed on malformed input, fixture includes the known divergence. Delete the Python rule logic only after one release with no fallback. |
| **RPC parity** | No `dirgha.rpc` method is added or changed; the CLI subcommand is outside the 128-method contract. | Keep `protocol/app-server.schema.json` untouched; run the existing `protocol:check` and contract-inventory tests unchanged. If a later phase exposes this over `dirgha.rpc`, update schema, generated types and `desktop/src/rpc/contract-inventory.test.ts` together. |
| **Packaging** | Frozen sidecar bundle is Python-only and currently has no `dirgha-native-host`; the sidecar runs without a system Rust toolchain. | Bundle the release `dirgha-native-host` beside the sidecar or in Tauri resources; resolve bundle-relative path before PATH; keep Python fallback so an absent binary degrades to today's behaviour. Add bundle check to the sidecar build test path. |
| **Memory expectation** | Scrub is a startup-only, small allocation path; it will not visibly move the 86–112 MB sidecar figure. | State the win honestly: this phase removes a duplicate rule set and proves parity/flag/packaging. Memory movement is judged only when policy/provider/session paths move, against the perf README's measured baseline. |
| **Cross-workspace build coupling** | `desktop/src-tauri` is a separate Cargo workspace; adding `dirgha-core` as a path dependency changes its build graph. | Phase 1 does not add that dependency; Tauri keeps its tested local implementation and is checked against the same fixture. |

### Rollback and flag plan

- Flag: `DIRGHA_RUST_EXEC_ENV`, read once at sidecar startup in `app_server/env_scrub.py`.
  `0`/unset = existing Python implementation (default for the first release); `1` = call
  `dirgha-native-host scrub-env` and apply the delta, falling back to Python on any
  failure with a diagnostic line.
- Rollout: land the Rust module, CLI subcommand, fixture and three test consumers with the
  flag default off; enable it in CI/e2e; after one release cycle with green parity, flip
  the default to on while keeping fallback; remove the Python rule logic only after a
  further release with no fallback diagnostics.
- Rollback: set the flag to `0` (no code revert, no data migration). The operation is
  idempotent and mutates only the sidecar process environment before serving; both paths
  produce identical deltas on the fixture corpus. There is no RPC, database or receipt
  change to unwind.

## 4. Non-goals

- **UI stays React + Tauri.** No rewrite of `desktop/src/`, Tauri commands, design tokens
  or RPC transport in this plan.
- **No full sidecar replacement.** The Python upstream runtime, agent loop, tools,
  providers, OAuth, MCP, terminal, git services, skills and plugins stay where they are.
  Phase 1 moves one startup scrub rule set.
- **No new RPC methods or protocol version change.** `dirgha.rpc` 1.0,
  `protocol/app-server.schema.json` and generated types are unchanged in phase 1.
- **No Rust sandbox backend.** bwrap/Seatbelt/Landlock/Windows confinement, seccomp,
  cgroups and microVM tiers are not in phase 1; `dirgha-hostd` keeps its honest
  `CONTAINMENT_NONE` declaration.
- **No policy, approval or receipt semantic change.** The `lokahi-gate` rules, TS/Python
  approval state machines and `dirgha.receipt/v1` / `dirgha.host.receipt/v1` schemas are
  untouched.
- **No storage migration.** SQLite single-writer state and JSONL session files stay in
  Python; no HA/Postgres path is introduced.
- **No CLI/TUI TS kernel migration.** `src/kernel/` and `src/providers/` remain the
  CLI/TUI runtime for now.
- **No memory-target claim.** Idle ≤250 MB / active ≤350 MB remains a target from the
  perf evidence, not a phase-1 outcome.

## 5. Phase-2+ ordering (gates, not commitments)

Only after phase 1's fixture/flag/packaging seam is green:

1. **Policy decision** — first define the input/decision contract shared by
   `lokahi-gate` and the Python permission engine, then run `lokahi-gate` advisory-only
   behind a flag with a parity corpus before it can deny.
2. **Receipt verification parity** — port canonical `dirgha.receipt/v1` verification to
   `dirgha-core` (including RFC 8785 canonicalization) against the frozen
   `src/receipts/vectors/receipts-v1.json` corpus before touching legacy dialects or
   trust-store behaviour.
3. **Approvals and session store** — unify the approval model and persistence contract
   first; do not start a Rust store while Python and TS state machines disagree on
   statuses or formats.
4. **Provider streaming** — requires a Rust SSE adapter and a provider compatibility
   corpus; `llm-router` is non-streaming today.
