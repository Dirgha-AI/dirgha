# Security Policy & Generative AI Transparency Disclosure

## 1. Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.
Report vulnerabilities privately to:
- **Salik Shah:** `hello@dirgha.ai`
- **Sabin Ranjit:** external security contributor

Our response targets are acknowledgement within **48 hours** and a remediation status update within **14 days**. Patch, CVE, and CSAF timing depends on severity, reproducibility, and maintainer capacity; no fixed publication deadline is guaranteed.

## 2. Cryptographic & Runtime Security Invariants

1. **Pre-Execution WASM Firewall (`crates/lokahi-gate`):** In Lokahi enforce mode, governed tool calls are evaluated against the WebAssembly safety rules before execution. Lokahi is off by default in the developer profile, and no fixed evaluation-latency guarantee is made.
2. **S2 Approval Boundary:** Native Rust `S2` actions require a signed, single-use approval from one configured trusted approver, with a default 45-second lifetime. Silence, invalid signatures, and replayed nonces are refused. TypeScript approvals and native `lokahi.s2.v1` tickets are separate formats; the native S2 path is single-approver, while the control-plane approval queue supports an optional m-of-n quorum (`packages/control-plane/src/approvals/quorum.ts`).
3. **Limited Secret Masking:** Privacy integrations replace registered secrets and a limited set of token prefixes with handles. They are not a comprehensive PII detector and do not guarantee that all sensitive data is removed before a model request.
4. **Experimental Browser DOM Integrity:** The Firefox extension tracks DOM generations and node indices, but its DOM digest remains a client-side placeholder (`client_pending_native_hash`). Native `dom_verify_target` fails closed because no authoritative browser snapshot provider is connected; caller snapshots are not certified as live-page integrity.

## 3. Generative AI Policy & Provenance Disclosure (NLnet GenAI Policy v2.0 Compliance)

In accordance with the **NLnet Foundation Generative AI Policy v2.0 (October 20, 2026)**:
- All security, capability-sandbox, and supply-chain crates (`crates/lokahi-gate`, `crates/arniko-audit`, `crates/dirgha-core`, `crates/native-host`) and our deterministic `tree-sitter` AST remediation rules are reviewed, tested, and maintained by human engineers.
- Automated AST fixes synthesized by `crates/arniko-audit` are **100% deterministic symbolic rewrites** and never invoke generative AI models.
- Any contributor using an AI assistant for read-only code review or inside higher-level experimental plugins must disclose the model and version in the git commit trailer (`Assisted-by:`).

## 4. Known Advisories & Accepted Risk Register

This section lists dependency advisories that remain open in the current tree. An entry here means the advisory has been **identified, scoped, and either mitigated or knowingly accepted** — not that it is fixed. Nothing in this section is a claim of full remediation: scanners will keep reporting the open items below until the follow-up work lands.

**State verified 3 December 2026** by inspecting `package.json`, `package-lock.json`, `desktop/package-lock.json`, `desktop/src-tauri/Cargo.lock`, and the installed `node_modules/` tree. Versions are resolved values, not declaration ranges.

| Advisory | Component | Resolved | Severity | Reachable in shipped build | Status |
|---|---|---|---|---|---|
| GHSA-4pf9-5fpx-xmr6, GHSA-rgjp-p5j7-w36x, CVE-2026-140235/140239 | `tar` (npm) | 7.5.23 | High | Install-time only, optional subtree | Open — follow-up scheduled |
| GHSA-8wcq-xq25-7fhm / CVE-2026-140014 | `cookie` (Rust) | 0.18.1 | Medium | Nil on Windows target | Open — accepted risk |
| GHSA-wrw7-89jp-8q8g / RUSTSEC-2024-0429 | `glib` (Rust) | 0.18.5 | Medium | Linux GUI builds only | Open — blocked upstream |
| GHSA-3xgq-45jj-v275 / CVE-2024-21538 | `cross-spawn` (npm) | 7.1.2 | High | No | **Closed** — override applied |

### 4.1 `tar` 7.5.23 — High (install-time, optional subtree)

**Dependency path:** `kokoro-js@1.2.1` (an `optionalDependencies` entry) → `@huggingface/transformers@3.8.1` → `onnxruntime-node@1.21.0` → `tar@^7.0.1`, which hoists to `tar@7.5.23`.

`onnxruntime-node@1.21.0` runs `postinstall: node ./script/install`, which unpacks the ONNX Runtime distribution archive using `tar`. The affected range for the current advisory set is `>=7.5.5, <8.0.0`, with **8.0.0 as the only patched release** for the symlink-chain escape (GHSA-4pf9-5fpx-xmr6).

**Why an override to `tar` 8 is deliberately not applied:** `onnxruntime-node` declares `tar: ^7.0.1`. Forcing a major outside a dependent's declared range pushes an untested extraction path into an install script, where the failure mode is a silently broken optional install rather than a compile error. That trade is not worth taking for a dependency we intend to remove outright.

**Current exposure:** `tar` is not a runtime dependency of the CLI, and no product code path accepts a user-supplied tarball. Extraction happens only during `onnxruntime-node`'s install script over the artifact it fetches. The path-traversal advisories therefore require compromise of the upstream artifact or its transport, not malicious input from a Dirgha user.

**Follow-up:** drop the `tar` 7 dependency by moving to `@huggingface/transformers` 4.x with `onnxruntime-node` 1.31.1. Not yet scheduled as of the verification date above.

### 4.2 `cookie` 0.18.1 — Medium (nil reachability on Windows)

**Dependency path:** `desktop/src-tauri/Cargo.lock`, pulled by `tauri`, `tauri-runtime`, and `wry`.

GHSA-8wcq-xq25-7fhm (RUSTSEC-2026-0594) covers private-cookie nonce reuse in processes that `fork()`. Affected `>=0.14.0, <0.18.3`; patched in `0.18.3`.

**Current exposure: nil on shipped targets.** Upstream is explicit that the flaw requires a Unix-like process that calls `fork()` without `exec()` and then adds private cookies on the forking thread, and that *"applications that never fork are not affected. This includes all applications on Windows."* The desktop app targets Windows first and does not fork, and the product does not use `cookie`'s `PrivateJar` directly. `SignedJar` is unaffected by design.

**Why the bump is deferred:** the patch is a transitive `cargo update` inside the desktop crate, and it must be validated on every target before landing. No MinGW/cargo verification environment is available on the current build host, so the bump cannot yet be shown not to break the desktop build. Patch once that verification exists; until then this is an accepted, documented risk rather than an untracked one.

### 4.3 `glib` 0.18.5 — Medium (Linux GTK stack only)

**Dependency path:** `desktop/src-tauri/Cargo.lock` via Tauri → `webkit2gtk` → `gtk` 0.18.x → `glib` 0.18.5.

GHSA-wrw7-89jp-8q8g (RUSTSEC-2024-0429) describes unsoundness in the `Iterator`/`DoubleEndedIterator` implementations for `VariantStrIter`, which under optimization produces undefined behaviour observed as `NULL`-pointer crashes. Affected `>=0.15.0, <0.20.0`; patched in `0.20.0`.

**Current exposure:** Linux GUI builds only. Windows (WebView2) and macOS (WKWebView) do not compile the GTK/glib stack, and the CLI/TUI ships with no GTK dependency at all. Upstream impact is a crash in the GUI render path, not remote code execution.

**Why the bump is deferred: stack alignment required.** `glib` 0.20 belongs to the GTK4-era line, and `gtk` 0.18.x / `webkit2gtk` are pinned to the `glib` 0.18 series, so `glib` cannot move on its own. No `0.18.6` backport is published (crates.io returns 404 for that version as of the verification date), leaving `>=0.20.0` as the only patched release. The real remedy is a coordinated GTK/Tauri stack migration, not a version bump.

### 4.4 `cross-spawn` — Closed by override

CVE-2024-21538 (GHSA-3xgq-45jj-v275) is a ReDoS affecting `cross-spawn >=7.0.0, <7.0.5` and `<6.0.6`; patched in `7.0.5` / `6.0.6`.

**Mitigation already applied:** the root `package.json` pins `"overrides": { "cross-spawn": "^7.1.2" }`, and `package-lock.json` resolves `cross-spawn@7.1.2`, which is above the patched floor. This is the one item in this register that is genuinely closed.

**Caveat for auditors:** `desktop/` and `harness/` are separate trees with their own lockfiles, and the root `overrides` block does not propagate into them (`desktop/` additionally carries its own `overrides` for `nanoid`). Neither tree currently resolves `cross-spawn` at all, but a root-level `npm audit` does not cover them, so each must be re-checked independently whenever its dependencies move.

---

Items in this register are re-verified against the lockfiles at each release. If you believe one of these assessments is wrong — for example, that a reachability claim is too generous — report it through the channel in Section 1 rather than opening a public issue.
