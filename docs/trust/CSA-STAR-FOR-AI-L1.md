# CSA STAR for AI Level 1 — draft self-assessment

<!-- evidence: scripts/__tests__/trust-artifacts.test.mjs -->

> **Draft. Not submitted. Not a certification.** STAR for AI is a Cloud Security Alliance
> program; a public entry exists only after CSA publishes the submission. Until then this file is
> an internal draft and must not be cited as a certification, an attestation or a rating. Drafted
> 2026-12-23.

## What the AI programme has to answer

The STAR for AI questionnaire asks a provider to describe how AI systems are governed, how the
data behind them is handled, how model behaviour is constrained and evaluated, and how incidents
are found. For Dirgha the honest framing comes first: **Dirgha does not train or serve a
foundation model.** It governs agents that call models, verifies code with deterministic scanners,
and records decisions in signed logs. Most AI-governance questions therefore resolve to one of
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
| Model inventory and provenance | Partial | We do not ship a model. The adapters record the model identifier and version per call, so a customer can reconstruct which model produced a decision. No third-party model cards are redistributed. |
| Training data governance | Not applicable | No model is trained on customer data. The open evaluation corpora we publish are separate, licensed and documented; the adversarial corpus used for the policy gate is described in the evaluation plan. |
| Prompt injection and goal hijacking | Partial | Every tool call is evaluated against signed rules outside the model, and critical actions need a single-use signed approval. The gate is a pattern-based first pass with a known miss rate; there is no independent measurement of that rate. |
| Model output used as code or as an action | Partial | Generated code is not executed without a test gate; verification runs happen in network-disabled containers with read-only source mounts. Symbolic remediation is deterministic and never model-generated. |
| Human oversight of high-risk actions | Partial | Signed single-use approval with a short expiry, fail-closed on silence. One approver; multi-steward and k-of-n approval are not shipped. |
| Evidence, logging and auditability | Yes | Hash-chained, Ed25519-signed decision logs that verify offline against a public key, plus per-run receipts. Integrity, not judgement: a valid signature proves the record was not edited. |
| Data minimisation and residency | Partial | Local-first by default; telemetry is off unless enabled; the hosted Console is the only place we process account data. Hosted deployments are single-region. |
| Evaluation and red-teaming | Partial | A sandbox red-team suite and an evaluation plan exist for the policy gate. There is no published held-out benchmark and no independent red-team engagement. |
| AI-specific incident response | Partial | The disclosure channel accepts AI-specific reports and the advisory register covers model-layer defects. There is no separate AI incident classification or reporting clock. |
| Transparency to end users | Partial | Model identity is recorded per call and the limits of the gate are documented in `SECURITY.md` and the security questionnaire. The product does not currently label model-written text for end users. |
| Third-party and foundation-model dependencies | Partial | Model providers are the customer's own contractual relationship, not a Dirgha subprocessor. Where we use an upstream model in our own research, the licence and the usage constraints are recorded. |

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
