/**
 * Mapping between the canonical `dirgha.evidence-bundle/1` schema and the
 * module host's `EvidenceBundle` contract.
 *
 * Trust boundary — the explicit contract chosen here:
 *
 * - `canonicalBundleToHostBundle` REQUIRES a pinned Ed25519 public key and
 *   verifies every receipt with the canonical verifier
 *   (`verifyBundle` from `src/evidence/decision-receipt.ts`) before it maps
 *   anything. There is no unverified path: a missing/invalid key, a wrong
 *   schema, an empty bundle, or a receipt whose signature does not verify
 *   under the pinned key throws and returns nothing.
 * - A successful return means only that (a) the canonical signatures verified
 *   under the pinned key and (b) the references are well-formed host
 *   references. It is NOT a host/module verification result: the returned
 *   bundle carries no validity flag, and `ModuleHost.verifyEvidence` plus a
 *   module's own `verifyEvidence` still judge the module evidence
 *   separately. Mapping is not verification by a module.
 * - `evidenceRefsToCanonical` / `hostBundleToCanonicalReceiptInput` only
 *   convert host references into canonical receipt `evidenceRefs` (deep
 *   cloned, strictly JSON values). They create no receipt, sign nothing,
 *   verify no signature, and authorize nothing. The core
 *   (`createDecisionReceipt` / `signReceipt` in `src/evidence`) owns
 *   canonicalisation, signing, and receipts.
 * - References that cannot round-trip as canonical JSON (non-finite
 *   numbers, `undefined`, functions, symbols, bigints, circular structures,
 *   or non-plain objects) are rejected loudly instead of being silently
 *   dropped or coerced by the canonicaliser.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import {
  validateEvidenceBundle,
  validateEvidenceReference,
  type EvidenceBundle as HostEvidenceBundle,
  type EvidenceReference,
} from "./contracts.js";
import { canonicalizeJcs } from "../evidence/canonical.js";
import {
  EVIDENCE_BUNDLE_SCHEMA,
  verifyBundle,
} from "../evidence/decision-receipt.js";

/** Pinned Ed25519 public key accepted by the canonical verifier. */
export type CanonicalEvidencePublicKey = string | KeyObject;

/**
 * The `actionId` / `evidenceRefs` slice of a canonical
 * `DecisionReceiptInput`, converted from a host bundle. Suitable to spread
 * into core receipt creation; creating and signing the receipt is the
 * core's job, not this adapter's.
 */
export interface HostBundleCanonicalReceiptInput {
  readonly actionId: string;
  readonly evidenceRefs: EvidenceReference[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Reject any value that cannot round-trip as canonical JSON. Stricter than
 * the canonicaliser alone, which drops `undefined` object members and
 * coerces `undefined` array entries to `null`: both are rejected here.
 */
function assertCanonicalJsonValue(
  value: unknown,
  path: string,
  seen: Set<object>,
): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`${path} must be canonical JSON: non-finite number`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error(`${path} must be canonical JSON: circular structure`);
    }
    seen.add(value);
    // Index iteration, not `forEach`/`map`: those skip sparse-array holes,
    // which JSON would coerce to `null` and JCS would emit as invalid
    // text such as `[,]`. A missing index is not canonical JSON.
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, String(index))) {
        throw new Error(
          `${path}[${index}] must be canonical JSON: sparse array hole`,
        );
      }
      assertCanonicalJsonValue(value[index], `${path}[${index}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${path} must be canonical JSON: non-plain object`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`${path} must be canonical JSON: symbol-keyed properties`);
    }
    if (seen.has(value)) {
      throw new Error(`${path} must be canonical JSON: circular structure`);
    }
    const record = value as Record<string, unknown>;
    seen.add(value);
    for (const [key, entry] of Object.entries(record)) {
      assertCanonicalJsonValue(entry, `${path}.${key}`, seen);
    }
    seen.delete(value);
    return;
  }
  throw new Error(
    `${path} must be canonical JSON: value of type "${typeof value}"`,
  );
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    // Index iteration with an own-property check: `map` would silently
    // preserve a sparse-array hole (and the clone would escape canonical
    // JSON as `null`/`[,]`). Every public entry point asserts first via
    // `assertCanonicalJsonValue`; this guard keeps the clone itself safe
    // if it is ever reached directly.
    const clone: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, String(index))) {
        throw new Error(
          `value[${index}] must be canonical JSON: sparse array hole`,
        );
      }
      clone.push(cloneJsonValue(value[index]));
    }
    return clone;
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneJsonValue(entry)]),
    );
  }
  return value;
}

function cloneCanonicalRefs(refs: readonly unknown[]): EvidenceReference[] {
  // Reject a hole in the refs array itself before any `forEach`/`flatMap`/
  // `map` iteration, all of which skip missing indices (so host-bundle
  // validation, which also skips holes, cannot be the only gate here).
  // This is the funnel every public entry point clones through:
  // `canonicalRefsFromUnknown` (canonical -> host), the bare-list and
  // bundle paths of `evidenceRefsToCanonical`, and
  // `hostBundleToCanonicalReceiptInput` via `evidenceRefsToCanonical`.
  for (let index = 0; index < refs.length; index += 1) {
    if (!Object.hasOwn(refs, String(index))) {
      throw new Error(
        `$.evidenceRefs[${index}] must be canonical JSON: sparse array hole`,
      );
    }
  }
  const errors: string[] = [];
  for (let index = 0; index < refs.length; index += 1) {
    errors.push(
      ...validateEvidenceReference(refs[index], `$.evidenceRefs[${index}]`),
    );
  }
  if (errors.length > 0) {
    throw new Error(`invalid evidence reference: ${errors.join("; ")}`);
  }
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index];
    const path = `$.evidenceRefs[${index}]`;
    assertCanonicalJsonValue(ref, path, new Set());
    try {
      canonicalizeJcs(ref);
    } catch (error) {
      throw new Error(
        `${path} must be canonical JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const cloned: EvidenceReference[] = [];
  for (let index = 0; index < refs.length; index += 1) {
    cloned.push(cloneJsonValue(refs[index]) as EvidenceReference);
  }
  return cloned;
}

function canonicalRefsFromUnknown(
  refs: unknown,
  path: string,
): EvidenceReference[] {
  if (!Array.isArray(refs)) {
    throw new Error(`${path} must be an array`);
  }
  return cloneCanonicalRefs(refs);
}

function formatBundleErrors(
  errors: Array<string | { readonly index: number; readonly errors: string[] }>,
): string {
  return errors
    .map((error) =>
      typeof error === "string"
        ? error
        : `receipts[${error.index}]: ${error.errors.join("; ")}`,
    )
    .join("; ");
}

/**
 * Verify a canonical `dirgha.evidence-bundle/1` under a pinned public key
 * and map it to the host bundle shape `ModuleHost.verifyEvidence` consumes.
 *
 * All receipts must refer to one `actionId` (the host bundle carries a
 * single action); their `evidenceRefs` are flattened in receipt order and
 * deep-cloned. Receipt decisions, signatures, and bundle metadata are not
 * carried into the host bundle — the host result, if any, comes from module
 * verifiers judging these references, never from this mapping.
 *
 * Throws on any verification or shape failure. There is no path that
 * returns a host bundle for unverified canonical input.
 */
export function canonicalBundleToHostBundle(
  bundle: unknown,
  publicKey: CanonicalEvidencePublicKey,
): HostEvidenceBundle {
  if (publicKey === undefined || publicKey === null || publicKey === "") {
    throw new Error(
      "canonicalBundleToHostBundle requires a pinned public key: " +
        "refusing to map unverified canonical evidence",
    );
  }
  const verification = verifyBundle(bundle, publicKey);
  if (!verification.ok) {
    throw new Error(
      `canonical evidence bundle verification failed: ${formatBundleErrors(
        verification.errors,
      )}`,
    );
  }
  if (
    !isRecord(bundle) ||
    bundle.schema !== EVIDENCE_BUNDLE_SCHEMA ||
    !Array.isArray(bundle.receipts)
  ) {
    throw new Error("unsupported evidence bundle");
  }

  let actionId: string | null = null;
  const evidenceRefs: EvidenceReference[] = [];
  bundle.receipts.forEach((receipt, index) => {
    if (!isRecord(receipt) || !isNonEmptyString(receipt.actionId)) {
      throw new Error(
        `malformed receipt at receipts[${index}]: invalid actionId`,
      );
    }
    if (actionId === null) {
      actionId = receipt.actionId;
    } else if (receipt.actionId !== actionId) {
      throw new Error(
        "canonical evidence bundle receipts refer to multiple actions " +
          `(${actionId} vs ${receipt.actionId}); a host bundle carries one actionId`,
      );
    }
    evidenceRefs.push(
      ...canonicalRefsFromUnknown(
        receipt.evidenceRefs,
        `receipts[${index}].evidenceRefs`,
      ),
    );
  });

  return {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    // verifyBundle rejects an empty receipts array, so actionId was set.
    actionId: actionId!,
    evidenceRefs,
  };
}

/**
 * Convert a host bundle's (or a bare reference list's) `evidenceRefs` into
 * canonical receipt `evidenceRefs`, preserving `type`/`digest`/`state`/
 * `uri` and any extra JSON members exactly. References and bundles are
 * validated with the host contract validators; non-JSON values are rejected
 * rather than dropped. Returns deep clones — mutating the result cannot
 * mutate the caller's bundle. This conversion verifies and signs nothing.
 */
export function evidenceRefsToCanonical(
  bundleOrRefs: HostEvidenceBundle | readonly EvidenceReference[],
): EvidenceReference[] {
  if (Array.isArray(bundleOrRefs)) {
    return cloneCanonicalRefs(bundleOrRefs);
  }
  const bundle = bundleOrRefs as HostEvidenceBundle;
  const errors = validateEvidenceBundle(bundle);
  if (errors.length > 0) {
    throw new Error(`invalid host evidence bundle: ${errors.join("; ")}`);
  }
  return cloneCanonicalRefs(bundle.evidenceRefs);
}

/**
 * Convert a host bundle into the `actionId` / `evidenceRefs` slice the core
 * needs to create a canonical decision receipt. Does not create or sign a
 * receipt; use `createDecisionReceipt` / `signReceipt` in `src/evidence`
 * for that.
 */
export function hostBundleToCanonicalReceiptInput(
  bundle: HostEvidenceBundle,
): HostBundleCanonicalReceiptInput {
  const errors = validateEvidenceBundle(bundle);
  if (errors.length > 0) {
    throw new Error(`invalid host evidence bundle: ${errors.join("; ")}`);
  }
  return {
    actionId: bundle.actionId,
    evidenceRefs: evidenceRefsToCanonical(bundle),
  };
}
