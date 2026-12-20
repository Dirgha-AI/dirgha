# Gateway docs (`docs/gateway`)

Purpose: architecture, security review, and verification record for the Dirgha
Gateway surfaces (`src/gateway/`, `crates/llm-router`,
`packages/integrations/src/gateway.mjs`).

Files:
- `ARCHITECTURE.md` — components, data flow, trust boundaries, comparison with
  hosted LLM gateways, and capability matrix with file pointers.
- `SECURITY-REVIEW.md` — threats, mitigations, accepted risks/residual gaps.
- `VERIFICATION.md` — exact verification commands and results.

Invariants:
- Use neutral names ("hosted LLM gateways"); never put competitor names in
  these files.
- Mark capabilities honestly as present/partial/missing; update
  `VERIFICATION.md` with real command output when behavior changes.
