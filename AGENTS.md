# AGENTS.md

Instructions for AI coding agents working in this repository. Humans: see [README.md](README.md).

## What this repo is

Dirgha 2.0: a TypeScript coding agent (`src/`) and a Rust kernel (`crates/`) behind one launcher (`bin/dirgha.mjs`). The launcher sends kernel verbs (`--self-test`, `--mcp`, `cockpit`, `eval-robot`, and others listed in `V2_KERNEL_VERBS`) to `dirgha-native-host`, and everything else to the TypeScript CLI in `dist/cli/main.js`.

## Build and test

```bash
npm ci                              # Node 22+, npm 11 (the lock file is written by npm 11)
npm run lint                        # ESLint over src/ and bin/; must report 0 errors
npm run typecheck                   # must report 0 errors
npm run build                       # TypeScript -> dist/
npm test                            # offline unit + gateway + launcher tests
npm run test:pack                   # packs the tarball, installs it into a temp dir, runs the bin through its .bin symlink
npm run test:coverage               # offline suite under v8 coverage; fails below the floors set for src/safety, src/auth, src/providers and src/security
npm run test:e2e                    # live APIs, npm registry, symlink privileges
cargo test --workspace              # Rust tests
cargo build --release -p native-host
```

CI (Node 24) runs lint, typecheck, build, `npm test`, `npm run test:coverage` and `npm run test:pack` on every push to `main` (plus Rust on Linux and Windows). `npm test` is the required offline floor and must not modify `data/` or the real `~/.dirgha`: unit tests run with `HOME` pointed at a temp dir by `src/__tests__/setup/hermetic-home.ts`, and `src/__tests__/hermetic-home.test.ts` guards it. Environment-dependent tests live in `*.e2e.test.ts` and run through `npm run test:e2e`; some of those are slow or require privileges Windows does not grant by default.

## Layout

| Path | What lives there |
|---|---|
| `src/kernel/` | Agent loop, messages, event stream |
| `src/tools/` | Built-in tools and their registry (`index.ts`) |
| `src/providers/` | Model providers; add a new OpenAI-compatible one with `define-openai-compat.ts` |
| `src/safety/policy.ts` | Loads the WebAssembly gate; must fail closed |
| `src/cli/` | Subcommands and slash commands |
| `crates/native-host/` | MCP server, cockpit, CLI verbs (`src/lib.rs` holds the tool table) |
| `crates/lokahi-gate/` | Rules, S2 signature checks, ledger; also built to WebAssembly |
| `crates/*` | Other kernel crates (see README) |
| `plugins/robotics-physical-ai/` | MuJoCo sidecar (`mujoco_eval_sidecar.py`) |
| `extensions/firefox-mv3/` | Browser extension and the built `lokahi_gate.wasm` |

## Rules for changes

1. **Keep the gate fail-closed.** Any change to `src/safety/policy.ts` or `crates/lokahi-gate` must keep refusing when the gate is missing, errors or returns an unknown value. Add a test for each new case.
2. **Never report a result you did not compute.** Tools that don't call a real service must return `"simulated": true` and start their description with `Demo:`.
3. **No secrets in the repo.** Tests may create keys under `data/keys/`; that folder is git-ignored. Never commit `.key`, `.pem` or `.env` files, or real API keys in fixtures.
4. **No new network calls in tests.** Tests run offline in CI.
5. **Keep tool counts honest.** If you add or remove an MCP tool, update `bin/dirgha.mjs`, `bin/dirgha.test.mjs` and the README.
6. **Licence.** New files are Apache-2.0. Don't copy code from projects with incompatible licences; record third-party code in `THIRD_PARTY_NOTICES.md`.
7. **Sign off commits** (`git commit -s`).

## Release readiness, performance budgets, and the integration process

**What this process is called.** We develop on a **release train**: trunk-based
development with short-lived feature branches, one integrator merging to the
integration branch, and **gated verification at the merged tip** (local
typecheck/lint/focused tests, then the authoritative Linux suite, then an
independent read-only review) before anything is pushed to the private forge.
Architecturally the stack grows by **evolutionary architecture / the
strangler-fig pattern**: thin federated contracts (`dirgha-stack`) with product
repos adopting them one slice at a time, never a big-bang rewrite. Performance
is managed with **performance budgets** measured on the reference host, the
same way correctness is managed with test gates. Never rewrite or force-push a
published tag: post-release defects ship in a new SemVer PATCH.

**Release dry run (required before any tag).** On a clean Linux clone of the
exact tip to be tagged, sequentially: `npm run build`, `npm test`,
`npm run test:pack` (packs, installs into a temp dir, runs the installed bin —
this is the customer dry run), Control Plane typecheck + evidence tests, and
`npm ci --ignore-scripts --dry-run` to prove the committed lockfile is in sync
(the SBOM job installs nothing and trusts the lockfile). Review
`npm pack --dry-run --json --ignore-scripts` output: no `.env`, keys, `data/`,
or other local artifacts may ship. The tag must point at the commit whose
`package.json` version equals the tag; GitHub Actions then runs the Rust
matrix (`cargo test --workspace`), WASM build, SBOM, and trusted npm publish.
Bump PATCH for fixes atop a published version (e.g. published 2.1.7 → next
2.1.8); reserve MINOR for release-note-worthy capability whose marketing claims
match measured reality in every named surface.

**Performance budgets (measured 2026-12-09 at integ `785442d` on
`dirgha-server`, Linux reference host; evidence:
`swarm/2026-12-08-unified-stack/evidence/benchmarks-release-2026-12-09.json`).**
Tarball 1,317,641 B packed / 4,503,784 B unpacked / 1,034 files (`dist/` is
79% of unpacked weight). Cold `--help` p50 72 ms / 49 MB RSS; trivial verbs
still pay the full import graph (`evidence path` p50 1,233 ms / 81 MB,
`doctor` p50 1,798 ms p95 5,012 ms / 110 MB); Control Plane startup-to-health
419 ms at 112 MB idle RSS; receipt verify is not a bottleneck (0.15 ms per
receipt in a 100-receipt bundle, warm). Budgets: investigate any >20%
regression against these numbers at a release candidate; ceilings — packed
≤1.5 MiB, unpacked ≤5 MiB, `--help` p95 ≤250 ms, one-shot CLI peak ≤150 MB,
Control Plane idle ≤150 MB. Measure only on the idle Linux reference clone,
sequentially, with `/usr/bin/time -v` for RSS; never quote numbers taken on
the loaded Windows laptop as release evidence.

**Efficiency rules learned (apply to new work).**
1. **Lazy-load heavy graphs.** `--help` is fast because it bypasses the TUI/
   provider/MCP import graph; every verb should declare its import weight and
   fast-path trivial commands the same way. Importing everything to print a
   path costs ~1.2 s and ~80 MB today — that is the main cold-start tax, not
   crypto or I/O.
2. **A process is a budget unit.** Each supervised service pays a full runtime
   baseline (~50–110 MB). Prefer in-process modules (module host) for
   same-language work; reserve sidecars for non-Node runtimes. Stack RAM is
   the sum of processes, so count them in `stack.yaml` reviews.
3. **No shell-outs in polling paths.** Windows process-identity checks spawn
   PowerShell per call; cache the spawn-time identity and only re-verify when
   signalling. Health waits should back off instead of fixed high-frequency
   polling under load.
4. **Fail-closed can still be fast.** Receipt verification (0.15 ms) and
   atomic SQLite ingest are negligible beside startup costs; keep them
   synchronous and simple, and spend optimization effort on import graphs and
   process count first.
5. **Re-measure at the merged tip, on the reference host, every release.**
   Branch-level numbers do not compose; budgets apply to the shipped artifact.

**Competitor naming / IP hygiene.** Parity research stays internal. Never name
competitor products in releases, release notes, changelogs, marketing, or
public docs, and never frame Dirgha work as copying them. Studying public
surfaces and building to the same standards is fine; integrating third-party
code is fine when its licence permits (record it in `THIRD_PARTY_NOTICES.md`
with a compatibility test). Competitor names belong only in internal
research/evidence files — or a future dedicated comparison page if approved.

## Using Dirgha's tools from another agent

Start the MCP server over stdio:

```bash
dirgha-native-host --mcp          # or: node bin/dirgha.mjs --mcp
```

Send `initialize`, then `tools/list`. Every tool call passes through the gate. If a response includes `"simulated": true`, treat it as demo output, not a real result.
