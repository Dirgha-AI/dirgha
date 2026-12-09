# Abundance payment module

This adapter evaluates a payment intent; it does **not** custody funds, execute a
payment, provide a payment rail, or claim mainnet readiness. External audit is
still required. The caller supplies the artifact digest and signature reference.

## Trust boundary

- The injected `AbundanceBackend` is authoritative for mandate signature and
  coverage, entity/agent/payee scope, caps, balances, time windows, and approval
  state. The adapter performs only structural checks so missing data cannot
  become `ALLOW`.
- The core owns decision composition and the canonical decision receipt. An
  Abundance authorization response is evaluation evidence, not permission to
  settle. A settlement obligation remains after `ALLOW`.
- The adapter has no signer, wallet, transaction broadcaster, escrow, or custody
  capability. `getSettlement` reads evidence from the backend; it never causes a
  settlement.
- The manifest uses `in-process` isolation because this module is pure mapping
  code and provides no isolation boundary itself. Deployments must trust the
  injected backend and should place it behind an independently audited sidecar
  where required.

## Seam

`createAbundanceModule({ backend, artifactDigest, signatureRef })` maps spend,
external-commitment, and estimated-spend actions. The AP2-shaped mandate is read
from `ActionContext.arguments.mandate` (or a top-level `mandate`), with an optional
`mandateSignature`. The request and response are JSON-only. Allowed responses must
match the computed action digest and mandate id. Settlement evidence must name a
backend-returned reference; missing or failed settlement is never reported as
success.

The mandate shape and authorization semantics were informed by Abundance's
`src/payments/ap2-mandate.ts` and `src/policy/cedar.ts`. Abundance is licensed
Apache-2.0; no Abundance implementation code is imported or copied here.
