# CSA STAR for AI Level 1 — draft self-assessment

<!-- evidence: scripts/__tests__/trust-artifacts.test.mjs -->

**Release pointer:** `CHANGELOG.md` 2.2.10 (2026-12-30).

> **Draft. Not submitted. Not a certification.** STAR for AI is a Cloud Security Alliance
> program; a public entry exists only after CSA publishes the submission. Until then this file is
> an internal draft and must not be cited as a certification, an attestation or a rating. Drafted
> 2026-12-23; re-verified against the repository at its default branch on 2026-12-26.

## What the AI programme has to answer

The STAR for AI questionnaire asks a provider to describe how AI systems are governed, how the
data behind them is handled, how model behaviour is constrained and evaluated, and how incidents
are found. For Dirgha the honest framing comes first: **Dirgha does not train a foundation model and does
not operate a hosted model service.** It governs agents that call models the customer configures
(hosted providers or local Ollama/llama.cpp), verifies code with deterministic scanners, and
records decisions in signed logs. The P2P cluster crate is a prototype transport;
pipeline-parallel inference is not implemented. Most AI-governance questions therefore resolve to one of
three answers:

- the control sits in **our** layer (policy gate, approvals, receipts, sandbox);
- the control sits with the **model provider the customer configures** (model training data, model
  cards, provider terms), and we say so instead of absorbing their claims;
- the control is **not implemented** by anyone in the chain, and we say that too.

## Position by risk area

The questionnaire rows will be mapped to the CSA AI Controls Matrix at submission. This draft
records the position per risk area, so the mapping is a transcription rather than a fresh argument.

| Risk area | Position | Position detail and limit |
|---|---|---|
| AI governance and accountability | Partial | A named owner, a published policy for generative-AI use in the codebase, and a disclosure rule for AI-assisted commits. No AI ethics board and no formal model-risk committee. |
| Model inventory and provenance | Partial | We do not ship model weights; the optional on-device TTS (`kokoro-js`) downloads its model on first use. The cost ledger and agent events record the model identifier per call, so a customer can reconstruct which model produced a decision; decision receipts themselves do not carry a model field. No third-party model cards are redistributed. |
| Training data governance | Not applicable | No model is trained on customer data. The open evaluation corpora we publish are separate, licensed and documented; the adversarial corpus used for the policy gate is described in the evaluation plan. |
| Prompt injection and goal hijacking | Partial | In enforce profiles (team, enterprise, robotics), every tool call is evaluated against rules outside the model (compiled WASM rules; signed policy manifests in the enterprise profile), and critical actions need a single-use signed approval. The gate is a pattern-based first pass with a known miss rate; there is no independent measurement of that rate. The gate is off by default in the developer profile. |
| Model output used as code or as an action | Partial | Tool calls are evaluated by the gate in enforce profiles and critical actions need a signed single-use approval; sandboxed command runs use network-disabled, read-only mounts (bubblewrap/Seatbelt/container). Symbolic remediation is deterministic and never model-generated. The gate and sandbox are off by default in the developer profile, and no test gate stands between generated code and execution. |
| Human oversight of high-risk actions | Partial | Signed single-use approval with a short expiry, fail-closed on silence. Single approver by default; optional m-of-n quorum on the control-plane approval queue; the native S2 path is single-approver. |
| Evidence, logging and auditability | Yes | Hash-chained, Ed25519-signed decision logs that verify offline against a public key, plus per-run receipts. Integrity, not judgement: a valid signature proves the record was not edited. |
| Data minimisation and residency | Partial | Local-first by default; telemetry is off unless enabled; where a hosted Console is contracted separately, it is the only place we process account data. The public repository ships server code, not a hosted service (`docs/privacy/DATA-RESIDENCY.md`); hosted deployments are single-region. |
| Evaluation and red-teaming | Partial | A sandbox red-team suite and an evaluation plan exist for the policy gate; two small-subset AgentDojo runs are committed and evidence gate availability, not ASR reduction. There is no published held-out benchmark and no independent red-team engagement. |
| AI-specific incident response | Partial | The disclosure channel accepts AI-specific reports; the advisory register records open dependency advisories. There is no separate AI incident classification or reporting clock. |
| Transparency to end users | Partial | Model identity is recorded per call in the cost ledger and agent events, and the limits of the gate are documented in `SECURITY.md` and the security questionnaire. The product does not currently label model-written text for end users. |
| Third-party and foundation-model dependencies | Partial | Model providers are the customer's own contractual relationship, not a Dirgha subprocessor. The repository does not redistribute third-party model weights; the optional on-device TTS package (`kokoro-js`) downloads its model on first use. |

## Statements the draft deliberately avoids

- “Responsible AI” as an adjective with no artefact behind it.
- Any claim that the policy gate *prevents* prompt injection. It reduces a class of failures and
  fails closed; it does not detect every attempt.
- Any claim of fairness, bias or safety evaluation of a foundation model, because we do not train
  or evaluate one.
- Any implication that a self-assessment is a certification.

## Before submission

1. Confirm with the owner whether the scope is the hosted Console only or the full product, since
   the answers differ (the self-hosted path has no Dirgha-side processing at all).
2. Resolve each **Partial** into one of: keep with the stated limit, narrow the scope, or schedule
   the work. Do not submit a row the owner would not defend on a call.
3. Map the rows to the current AI Controls Matrix and record the mapping version beside the
   submission date.
4. After publication, replace this file with the entry URL and the submission date; until then the
   filename stays a draft.
