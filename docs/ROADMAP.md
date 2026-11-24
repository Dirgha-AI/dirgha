# Dirgha 2.0 — Roadmap

The shipped state and the binding contract for what comes next.

## Shipped (v2.0.0)

- ✓ Unified TS coding agent (`src/`) + Rust kernel (`crates/`, 24 MCP tools) behind one launcher (`bin/dirgha.mjs`)
- ✓ Modular governance profiles (`developer`, `safe-dev`, `team`, `enterprise`, `robotics`) with per-session CLI toggles (`--lokahi`/`--no-lokahi`, `--arniko`/`--no-arniko`, `--no-gpu`) and fail-closed Enterprise Org Policy Lock (`/etc/dirgha/policy.json` / `DIRGHA_ORG_POLICY`)
- ✓ Full LOKAHI v1.1 conformance & cryptography (`src/safety/lokahi-crypto.ts`, `src/safety/lokahi-conformance.ts`, `dirgha policy keygen|init|sign|verify|approve|evidence`): RFC-8785 JCS + Ed25519 signed manifests, argument-level tool rules, dual-control 45s Ahimsa S2 approval tickets with replay defense, and SSRF-guarded external HTTP gateway adapter
- ✓ Runtime LOKAHI WASM gate wired into `createToolExecutor` (evaluating real tool payloads, LOKAHI manifests, argument rules, GPU residency/spend caps, and OS-CSPRNG cryptographic keys across Rust crates)
- ✓ Hardened security boundaries: fail-closed IPv6/DNS SSRF guard (`url-guard.ts`), symlink-safe workspace containment, strict sandbox fail-closed mode, Windows process-tree termination, and per-call timeout abort propagation
- ✓ Commercial Open GPU Cloud Market (`src/gpu/`): smart cheapest-compliant GPU router (`dirgha gpu find`), open third-party provider onboarding (`specs/GPU_PROVIDER_SCHEMA.json`, `dirgha gpu init-manifest|certify|register`), RFC-4180 finance chargeback CSV export (`dirgha gpu chargeback`), and zero-dependency partner starter server (`examples/gpu-provider-starter/`)
- ✓ Opt-in Arniko security automation (`dirgha scan` + `src/security/arniko-hooks.ts`): zero-dependency `dirgha-builtin-secrets` scanner with credential redaction, `onAgentOutput`/`onPreCommit` runtime hooks (bypassed in `developer` profile), honest external CLI detection (`gitleaks`/`semgrep`/`trivy`), OASIS SARIF v2.1.0 output, and Ahimsa-to-LOKAHI manifest bridge
- ✓ Multi-tab Enterprise Control Plane UI (`data/cockpit.html` + `scripts/dev-server.mjs`): live Governance & Compliance Evidence Pack generator, Open GPU Cloud Market certifier, Arniko SARIF secret scanner, and Physical AI/MuJoCo hardware viewport
- ✓ Production release & deployment engineering: cross-platform Rust kernel + `lokahi_gate.wasm` + SHA-256 GitHub Release workflow (`.github/workflows/publish.yml`), Docker Compose private stack (`docker-compose.private-stack.yml`), and hardened Kubernetes manifests (`deploy/k8s/dirgha-enterprise.yaml`)
- ✓ Multi-provider agent loop: 14+ provider families + any OpenAI-compatible/Ollama endpoint, BYOK pool with priority + LRU + cooldown + 4-tier failover cascade
- ✓ Ink TUI with streaming markdown, tool approvals, paste collapse, and virtualized transcript
- ✓ 29 built-in tools & 40 subcommands across `act`/`plan`/`verify`/`ask` modes
- ✓ Fleet parallel git-worktree agents, DAG chaining, sub-agent pool, session persistence, checkpoints, ledger search, LSP lookups, skills, and ESM extensions
- ✓ Physical AI MuJoCo evaluation harness with honest sidecar failure reporting (zero fabricated SAT passes)

## Hardening shipped (v2.0.2)

- ✓ Launcher corrected with `realpath` so `npx @dirgha/code`, global installs and `.bin` symlinks actually run; version read from the manifest.
- ✓ Offline suites run with a throwaway `HOME` (`src/__tests__/setup/hermetic-home.ts`) and never touch `~/.dirgha`; `cluster init` creates its config directory on a fresh machine.
- ✓ `npm run lint` (ESLint over `src/` and `bin/`), typecheck, build, offline tests and `npm run test:pack` are the required gates, enforced in CI and in `prepublishOnly`.
- ✓ Release chain ordered: npm publish waits for the native hosts and WASM gate; releases carry SHA-256 manifests, CycloneDX and SPDX SBOMs, cosign keyless signatures, and use `gh release --repo`.
- ✓ Coverage added for the fail-closed gate verdicts, provider HTTP/SSE framing, retry classification, rate limiter and circuit breaker, failover cascade, family fallback, tool registry, key pool and keystore, the secret scanner, skill prompt-injection scanner and S2 approval bus, plus context compaction and the OpenAI-compatible adapter's request mapping and event assembly.
- ✓ Coverage gate: `@vitest/coverage-v8` runs alongside the offline suite (`npm run test:coverage`) and fails CI when `src/safety/`, `src/auth/`, `src/providers/` or `src/security/` drop below their recorded floors.
- ✓ Packaging trimmed to 829 files / ~863 KB: no source maps, `SECURITY.md` included, no `.env` or `node_modules`.
- ✓ Repository docs: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, corrected install/flag/subcommand references, `@types/node` aligned with Node 22+ so SBOM generation works.

## Desktop app & sidecar (current wave, unreleased)

- ✓ Python sidecar (`app_server/`) speaking the desktop's generated JSON-RPC contract over stdio: `initialize` handshake, `artifact/list`, `artifact/read` (base64 binaries, 128 KiB truncation).
- ✓ Versioned artifact store: one version directory per write, per-attempt history preserved, offset-based progressive reads.
- ✓ `workflow/start`: walks the paper2code stages, writes the deliverable through the versioned store, and emits `workflow.started`/`workflow.updated`/`artifact.created`/`workflow.completed` as `Event` envelopes the desktop already reduces in `workspaceState`.
- ✓ Kernel gate verification: stages call `dirgha_gate_check` on the real `dirgha-native-host` binary; Lokahi verdicts land in the checkpoint and the deliverable.
- ✓ Dev wiring: the Tauri shell launches the sidecar in dev sessions; sandboxed `ArtifactPreview` renders artifacts in place.
- ✓ Plugin catalog + host-owned permission gateway in the sidecar: `plugins/list`/`add`/`set-enabled`/`remove` read `plugin.toml` manifests; enabled state and per-action authorization (`triggers` + `safety_mapping` tiers) live server-side in a state file plugins cannot write.
- [x] **paper2code codegen half** — the implement stage generates a solution module plus tests; the verify stage executes them under pytest and the run records a real pass/fail. Kernel/LLM-backed generation is the upgrade path.
- [x] **Live Tauri session wiring** — the packaged release binary (`dirgha-desktop`) launches headless and spawns the bundled sidecar from its resource dir (`target/release/app-server/`); driving that exact bundled binary over stdio runs a full paper2code session (`workflow.started` → codegen → verify passed → `artifact.created` → `workflow.completed`) with all notifications as `Event` envelopes. Visual inspector rendering still needs a human at a display; the machine is verified end to end.

## Next Milestones (v2.1+)

- **Real robotics policy & hardware adapters**: replace remaining `"simulated": true` demo tools with real VLA inference, LeRobot Hub push, and hardware CAD/manufacturing integrations behind S2 approvals.
- **Public GPU Cloud Partner Directory**: automated nightly health/latency certification for third-party providers implementing `specs/GPU_PROVIDER_SCHEMA.json`.
- **Enterprise Terraform modules & Helm chart repo**: signed OCI Helm chart publication complementing `deploy/k8s/dirgha-enterprise.yaml`.

## On deck

- **Pi-package npm marketplace** — `dirgha install npm:@foo/dirgha-pack` and `dirgha install git:github.com/user/repo` for full packages bundling extensions + skills + prompts + themes.
- **OAuth flows for Anthropic Pro / ChatGPT Plus / Copilot** — needs maintained client_ids per provider.
- **Web dashboard** — live HTML view of audit + cost + ledger.
- **Theme token upgrade** — semantic tokens replacing flat Palette; 11 baked-in themes from Gemini CLI's Apache-2.0 source.
- **Provider extensibility skill** — `/provider add <name>` slash command with 6-step recipe.
- **Sub-agent orchestration patterns** — consensus voting, divide-and-conquer beyond current fleet/DAG shapes.
- ~~**Artifact server endpoints**~~ — done: the `app_server` sidecar implements `artifact/read`/`artifact/list` with per-attempt version history and offset streaming; remaining work (codegen half, packaged-run wiring) is tracked under "Desktop app & sidecar".

## Task list

Priority order for the next contributor:

1. [ ] Tag `v2.0.2` and run the release workflow end to end; verify the npm provenance attestation, the cosign signatures and both SBOMs on the GitHub release.
2. [x] Pin every GitHub Action to a commit SHA (checkout, setup-node, upload/download-artifact, rust-toolchain, cosign-installer) and add Dependabot for `npm`, `cargo` and `github-actions`.
3. [x] Add a coverage gate: `@vitest/coverage-v8` with thresholds for `src/safety/`, `src/auth/`, `src/providers/`, wired into CI.
4. [x] Ship the artifact server endpoints the desktop preview needs (`app_server/` sidecar: versioned store, `artifact/list`/`artifact/read`, workflow runs, kernel gate checks).
5. [x] Wire the paper2code codegen half: workflow runs now generate a solution module and test file in the implement stage and run them under pytest in the verify stage; a run can fail for real (`verification_failed`), offline and deterministically (kernel/LLM path replaces the bodies when available).
6. [x] Verify one end-to-end packaged Tauri session: launch, workflow run, notifications verified headless (release binary + bundled sidecar, see "Live Tauri session wiring").
7. [x] Route plugin tool invocations through `PluginCatalog.authorize` at call time: `workflow/start` with a `pluginId` gates on the manifest before any stage runs.
8. [ ] Run the offline suite on Windows (Git Bash) and confirm the launcher symlink and process-tree tests skip or pass deliberately.
9. [x] Finish enterprise cluster auth: RBAC roles (`inference`/`operator`/`admin` with operation gating), OIDC identity validation (issuer/audience/expiry claims; JWT signature verification stays at the transport's JWKS step), and Ed25519-signed role bindings for locally-authenticated peers, in `crates/dirgha-cluster/src/authz.rs`.
10. [x] Publish the Terraform modules and signed OCI Helm chart: `infra/terraform/modules/dirgha-enterprise` (validated) with an air-gapped example deployment; `infra/helm/dirgha-enterprise` chart (lints, renders, packaged as `dirgha-enterprise-2.0.2.tgz`) with cosign OCI signing/publishing steps in `infra/helm/PUBLISH.md`. Actual `helm push` + `cosign sign` to the registry runs where the signing key lives — see PUBLISH.md.
11. [ ] Replace the remaining `"simulated": true` robotics tools with real adapters behind S2 approvals.
12. [x] Add a nightly e2e job (live provider probes + GPU provider certification) with alerting on failure.

## Constraints

- Every src file ≤ 200 lines.
- Every parity-matrix row closure cites a code path and a test.
- Every sprint ends with `npm test` green (offline unit, gateway, and launcher suites). Live-network and platform-specific checks run separately via `npm run test:e2e`.
- Soul and tone are not changed without explicit user request.
- No competitor names in code comments, file content, or stdout/stderr messages.

## How a fresh contributor picks up the work

1. Read `docs/ARCHITECTURE.md` for the kernel + provider model.
2. Read `docs/cli/index/index.md` for the full feature index.
3. Run `npm test` to confirm the offline green baseline.
4. Write or extend a test before changing code.
5. Open an issue or PR with the proposal.
