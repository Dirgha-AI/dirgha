# Security Policy & Generative AI Transparency Disclosure

## 1. Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.
Report vulnerabilities privately to:
- **Salik Shah:** `security@dirgha.ai`
- **Sabin Ranjit:** external security contributor

Our response targets are acknowledgement within **48 hours** and a remediation status update within **14 days**. Patch, CVE, and CSAF timing depends on severity, reproducibility, and maintainer capacity; no fixed publication deadline is guaranteed.

## 2. Cryptographic & Runtime Security Invariants

1. **Pre-Execution WASM Firewall (`crates/lokahi-gate`):** In LOKAHI enforce mode, governed tool calls are evaluated against the WebAssembly safety rules before execution. LOKAHI is off by default in the developer profile, and no fixed evaluation-latency guarantee is made.
2. **S2 Approval Boundary:** Native Rust `S2` actions require a signed, single-use approval from one configured trusted approver, with a default 45-second lifetime. Silence, invalid signatures, and replayed nonces are refused. TypeScript approvals and native `lokahi.s2.v1` tickets are separate formats; multi-steward and k-of-n approval are not shipped.
3. **Limited Secret Masking:** Privacy integrations replace registered secrets and a limited set of token prefixes with handles. They are not a comprehensive PII detector and do not guarantee that all sensitive data is removed before a model request.
4. **Experimental Browser DOM Integrity:** The Firefox extension tracks DOM generations and node indices, but its DOM digest remains a client-side placeholder (`client_pending_native_hash`). Native `dom_verify_target` fails closed because no authoritative browser snapshot provider is connected; caller snapshots are not certified as live-page integrity.

## 3. Generative AI Policy & Provenance Disclosure (NLnet GenAI Policy v2.0 Compliance)

In accordance with the **NLnet Foundation Generative AI Policy v2.0 (October 20, 2026)**:
- All security, capability-sandbox, and supply-chain crates (`crates/lokahi-gate`, `crates/arniko-audit`, `crates/dirgha-core`, `crates/native-host`) and our deterministic `tree-sitter` AST remediation rules are reviewed, tested, and maintained by human engineers.
- Automated AST fixes synthesized by `crates/arniko-audit` are **100% deterministic symbolic rewrites** and never invoke generative AI models.
- Any contributor using an AI assistant for read-only code review or inside higher-level experimental plugins must disclose the model and version in the git commit trailer (`Assisted-by:`).
