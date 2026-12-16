# ADR-0003: The mock billing rail is server configuration and cannot reach a customer

**Status:** Accepted
**Date:** 2026-12-16

## Context

The control plane needs an offline checkout and webhook path: the test suite and
the on-prem smoke must prove the payment state machine (order, activation, term
extension, cancellation) with no provider call and no money moving. The risk is a
rail a request can switch on, or one that survives beside real credentials —
either grants a paid plan to anyone who can reach the endpoint.

The predicate `billingMockEnabled` in `packages/control-plane/src/config.ts`
already encodes most of the answer: usable only when explicitly enabled, with a
non-empty webhook secret and public URL, and no hosted provider credential.

## Decision

1. Server configuration only: `DIRGHA_BILLING_MOCK=1` plus
   `DIRGHA_BILLING_MOCK_WEBHOOK_SECRET` and `DIRGHA_BILLING_MOCK_PUBLIC_URL`, read
   at startup. `checkoutProvider` in
   `packages/control-plane/src/billing/routes.ts` returns `"mock"` when the
   predicate is true and the requested provider otherwise, so a request field can
   neither enable nor override it.
2. Never a customer path: the mock is absent from `/api/v1/billing/status` unless
   enabled, and it is never advertised beside a hosted provider.
3. Disabled when real credentials exist: `billingMockEnabled` returns false if any
   hosted secret key or key id is present, so the two rails cannot coexist.
4. Fail closed on partial configuration: a missing webhook secret or public URL
   means the mock is off, and its webhook verifies its own signature header.
5. No price is invented: an amount or plan id the provider has not supplied stays
   unset, and the mock's order comes from the explicit request.

## Consequences

- A deployment that accidentally sets a hosted key loses its mock rail — the
  intended direction of the failure.
- The payment state machine is exercised in CI with no network and no
  credentials — the only way the term and expiry logic is tested.
- The predicate is the single arbiter, so every route calls it rather than
  reading the flag; settlement stays out of scope and the demo moves no funds.

## Alternatives considered

- A separate mock build or image — doubles the artifacts and lets tested code
  differ from shipped code, exactly where a payment bug hides.
- A request parameter or per-workspace toggle — a customer-reachable switch to
  self-activate a paid plan.
- Trusting the flag with a warning — a warning is not a guarantee.
