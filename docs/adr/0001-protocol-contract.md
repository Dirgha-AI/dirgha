# ADR-0001: One protocol schema is the source of truth

**Status:** Accepted
**Date:** 2026-12-16

## Context

Two boundaries exist. The desktop one is JSON-RPC 2.0, consumed through
`desktop/src/rpc/contracts.ts`, which derives `RpcMethod`, `MethodParams` and
`MethodResults` from the checked-in `desktop/src/generated/app-server.ts`. The
control-plane one is HTTP JSON under `/api/v1/…`, documented in
`packages/control-plane/README.md`.

Both can drift. The generated desktop file has no schema source and no generator
in this tree, so nothing regenerates it and nothing fails when an implementation
disagrees with it. `docs/KNOWN-LIMITS.md` records the result: 111 RPC methods
defined, 4 of 16 sampled methods implemented, the rest labelled unimplemented
rather than stubbed with fake data.

## Decision

1. Each boundary has one schema as its source of truth; client and service both
   consume artifacts generated from it, with no hand-written method name or type
   on either side.
2. Generated clients are generic over `MethodParams`/`MethodResults`, so an
   undefined method fails type-check, not at runtime.
3. A drift check is required: CI regenerates and fails when the checked-in
   artifact differs, and a schema method missing from the server fails unless it
   is explicitly listed as unimplemented with a reason.
4. Control-plane changes are additive: a delta is pasted into the web console's
   contract module, and no existing shape changes in place.
5. Current state is incomplete: the desktop schema source is missing, so rule 3
   cannot run and rule 1 holds only for the control plane. A tracked gap, not an
   accepted design.

## Consequences

- Adding a method is one schema edit plus regeneration, not two hand edits.
- Until the source returns, `app-server.ts` is the de facto source and a manual
  edit passes unnoticed.
- Compile-time safety exists on desktop only; the HTTP boundary stays a runtime
  validation.

## Alternatives considered

- Hand-maintained types on both sides — the drift this ADR exists to prevent.
- Runtime validation only — moves a compile-time mistake to a production 400.
- Generating from the server implementation — the implementation would define
  its own contract, and an unimplemented method would be invisible rather than
  explicit.
