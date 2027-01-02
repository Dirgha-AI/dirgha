# What Dirgha is now

<!-- evidence: desktop/src/rpc/contract-inventory.test.ts -->

**Date:** 21 December 2026 · **Scope:** as-built snapshot of this repository.
Every claim cites a repo path; targets are labelled **target**; no internal status,
pricing, or private evidence is included here (see `docs/PUBLIC-PRIVATE-POLICY.md`).

## 1. One paragraph

Dirgha is an open-source coding agent and control layer for autonomous work: a local-first
runtime that runs against the model provider you choose (cloud or local/offline), with
deterministic policy evaluated before every tool call, sandboxed execution with honest
degradation, digest-bound human approvals, offline-verifiable receipts, bounded spend and
durable runs. The same protocol (`dirgha.rpc` 1.0) drives the CLI, TUI, Desktop (Tauri),
Web console, mobile shell and MCP/IDE surfaces. Other products are modules under the
Dirgha name (`docs/MODULES.md`).

## 2. Built today

- **Planes and surfaces:** see `docs/architecture/STACK-TAXONOMY.md` and
  `docs/architecture/DIAGRAMS.md`.
- **Modules** (exact statuses from `docs/MODULES.md` / `modules.manifest.json`):

| Module | Repo alias | Status | Licence |
|---|---|---|---|
| Dirgha | `dirgha` | built-in | Apache-2.0 |
| Dirgha Avatars | `dirgha` | built-in | Apache-2.0 |
| Dirgha Guard (Lokahi) | `lokahi` | bundled (pinned gate WASM) | Apache-2.0 |
| Dirgha Receipts | `dirgha` | built-in | Apache-2.0 |
| Dirgha Lab | `dirgha` | built-in | Apache-2.0 |
| Dirgha Witness (Hetu) | `hetu` | separate | Apache-2.0 |
| Dirgha Pay (Abundance) | `abundance` | separate | Apache-2.0 |
| Dirgha Mail (Machine Mail / MIMP) | `machine-mail` | separate | MIT OR Apache-2.0 |
| Dirgha Scan (Arniko) | `arniko` | separate | Apache-2.0 OR MPL-2.0 |
| Dirgha Computer Use (Savvy) | `savvy` | separate (opt-in, default off) | Apache-2.0 |
| Dirgha Health (Sancho) | `sancho` | separate (vertical) | Apache-2.0 |
| Dirgha Science | `science` | separate | Apache-2.0 |

`dirgha scan --builtin --sarif` runs in-repo scanning without installing the separate
Dirgha Scan repository; missing external scanners are reported as missing, never as clean.

- **Progressive governance profiles** (`README.md`):

| Profile | Guard (Lokahi) policy gate | Scan (Arniko) |
|---|---|---|
| `developer` (default) | off | off |
| `safe-dev` | advisory (log only) | off |
| `team` | enforced (fail-closed) | pre-commit scan |
| `enterprise` | enforced + signed manifests | pre-commit and write guard |
| `robotics` | enforced + S2 human approval | on |

An organization lock at `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) fails closed
and cannot be overridden by flags (`src/safety/modules-config.ts`).

## 3. How a user starts

```bash
npm install -g @dirgha/code
dirgha demo     # zero-key offline proof
dirgha doctor   # exits 0 when CLI + WASM gate are healthy
```

- **Governed coding task:** `dirgha verify "<task>" --accept "<command>"` (the agent
  cannot declare its own success; `README.md` Quick start).
- **Policy in front of another agent:** `dirgha gateway` (loopback gateway, `src/gateway/`).
- **Surfaces:** CLI (`src/cli/`), TUI (`src/tui/`), Desktop (`desktop/`), Web console
  (`packages/control-plane/`), mobile (`mobile/`), MCP/IDE (`src/mcp/`, `crates/native-host/`).
- **Guided paths:** `docs/getting-started.md`, `docs/AGENT-INTEGRATION.md`,
  `docs/DEMO-GOVERNED-TEAMMATES.md`, `docs/architecture/AVATARS.md`.

## 4. Measured state (in-repo evidence)

| Measurement | Value | Source |
|---|---|---|
| Desktop memory (Linux AppImage) | hosted-gate idle 193.9–207.3 MB on WebKitGTK 2.54.5 (stub sidecar excluded); full tree with Python sidecar 286.6 MB; 21 Dec full-session baseline ~471 MB idle / ~520–576 MB active | `desktop/evidence/perf/README.md` (25 Dec 2026 re-measurement; 21 Dec 2026 baseline) |
| Desktop shell ready (web bundle, headless Chromium) | 854 ms median (n=5) | `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md` |
| Desktop bundle (gzip total) | 1.48 MB | `desktop/bundle-budget.json` |
| Design conformance | 7 palettes, 518 contrast pairs, 604 files, 6 documented exceptions | `scripts/design-conformance.mjs --check` |
| Desktop gap matrix | 34 rows: 17 verified / 17 unverified / 0 not started | `docs/validation/desktop-gap-matrix.json` (22 Dec 2026) |
| Desktop rendered screenshots | 27 PNGs (9 scenes × 3 widths) | `docs/validation/screenshots/desktop/INDEX.md` |
| Desktop responsive captures | 54 PNGs (9 scenes × 3 widths × 2 themes) | `desktop/evidence/responsive-matrix/INDEX.md` |
| Desktop DOM journeys | 29/29 scenarios | `desktop/evidence/workflows/REPORT.md` |
| Desktop RPC contract | 128 schema methods, 25 notifications; 126 quoted, 41 uncalled | `protocol/app-server.schema.json`, `desktop/src/rpc/contract-inventory.test.ts` |
| Installer smoke workflow | written (`desktop-install-smoke.yml`); not a shipped-signing proof | `.github/workflows/desktop-install-smoke.yml` |

## 5. Honest limits today

From `docs/KNOWN-LIMITS.md`, `README.md`, `docs/desktop/RELEASE.md` and
`docs/experience/SCREENS-AND-FLOWS.md`:

- **Signing:** Windows/macOS installers are unsigned; signed/notarized installers are not
  proven. The unsigned draft path is explicit manual dispatch only, not for distribution.
- **Host transport:** `dirgha-hostd` binds loopback; relay/Noise transport crates exist but
  the off-machine path is not deployed.
- **Browser and voice:** the browser tool is headless, single-page per process and needs
  Playwright browsers; voice is one-shot transcription, not realtime conversation.
- **Computer use:** optional Savvy MCP is disabled by default (dry-run default); no native
  desktop-control tool ships enabled by default.
- **Eval harness:** foundation only (`src/eval/`); SWE-Bench Lite and Terminal-Bench loaders
  exist behind an injected executor; no benchmark numbers are claimed.
- **State:** single-writer SQLite on one host; no HA/failover; no Postgres path (design note: `docs/design/store-ha-design.md`, not implemented).
- **Compliance:** pre-audit — no SOC 2/ISO certification, no independent penetration test.
- **Surface parity:** web-console React screens live in a separate project; mobile has no
  rendered matrix and no send-turn/BYOK flow; TUI/CLI lack end-to-end journey tests;
  enterprise settings sections are honest placeholders.
- **Module versions:** no recorded drift as of 1 January 2027 — Dirgha Guard 1.3.4
  (`pyproject.toml`, tag `v1.3.4`, PyPI `lokahi` 1.3.4), Dirgha Scan 0.4.1 (`package.json`,
  `Cargo.toml`, tag `v0.4.1`, npm `@dirgha/arniko` 0.4.1) and Dirgha Computer Use 0.2.1
  (`pyproject.toml`, tag `v0.2.1`, PyPI `dirgha-savvy` 0.2.1) agree with `modules.manifest.json`
  (`docs/MODULES.md`).

## 6. Direction (targets, not shipped)

| Direction | Target | Grounding |
|---|---|---|
| Signed installers | credentialed `desktop-v*` tag run, signed + notarized, SBOM/VEX | `docs/desktop/RELEASE.md`, `.github/workflows/desktop-release.yml` |
| Desktop memory | idle ≤250 MB / active ≤350 MB | `desktop/evidence/perf/README.md`, `desktop/scripts/measure-memory.mjs` |
| Native startup | cold start ≤2 s | `desktop/scripts/bench-desktop.mjs` (web baseline today) |
| Rust core migration | move hot runtime primitives into `crates/` / Tauri host; Python sidecar shrinks | `docs/architecture/STACK-TAXONOMY.md` (planes), `crates/`, `desktop/src-tauri/src/sidecar.rs` |
| Unified approvals/receipts | one approval model and one receipt chain across surfaces | `docs/architecture/STACK-TAXONOMY.md`, `docs/experience/SCREENS-AND-FLOWS.md` |

## Verification note

Repository paths cited in this document were checked to exist in this worktree on
21 December 2026. Private strategy, pricing, benchmark baselines and risk findings are
kept outside this repository (`docs/PUBLIC-PRIVATE-POLICY.md`).
