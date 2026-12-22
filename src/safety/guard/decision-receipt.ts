/**
 * Guard decision receipts — canonical `dirgha.receipt/v1` evidence for every
 * Guard policy decision.
 *
 * The receipt payload is deterministic: it carries the verdict, sorted rule
 * ids, the decisive rule id, the policy snapshot token, the canonical action
 * digest, the trace digests and the calling module. No timestamp or random id
 * enters the hashed body: `issued_at` and `nonce` live on the receipt
 * envelope, outside `payload` (which is what `payload_sha256` commits to), so
 * the same decision always produces the same payload bytes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
  type CryptoKeyInput,
} from "../../receipts/canonical.js";
import { verifyReceipt, signReceipt, type ReceiptVerifyOptions } from "../../receipts/receipt.js";
import type {
  CanonicalReceipt,
  ReceiptVerification,
} from "../../receipts/schema.js";
import { GUARD_DECISION_LOG_SCHEMA, type GuardDecision } from "./types.js";

/** Receipt `kind` for Guard policy decisions. */
export const GUARD_DECISION_RECEIPT_KIND = "guard.decision" as const;

/** Ed25519 signer used to emit Guard receipts (a Dirgha ID key id + seed). */
export interface GuardReceiptSigner {
  keyId: string;
  privateKey: CryptoKeyInput;
}

export interface GuardDecisionReceiptInput {
  decision: GuardDecision;
  /** Guard adapter/module that produced the decision (e.g. "dirgha-cli"). */
  module: string;
  signer: GuardReceiptSigner;
  /** Envelope timestamp override (tests / replay); never part of the payload. */
  issuedAt?: string;
  /** Envelope nonce override (tests / replay); never part of the payload. */
  nonce?: string;
}

/**
 * Canonical action digest: SHA-256 over the JCS of the masked call material
 * (tool, action, target) bound to the trace inputs digest. Deterministic and
 * free of raw secrets/PII because the trace inputs are already masked.
 */
export function computeGuardActionDigest(decision: GuardDecision): string {
  const inputs = decision.trace.inputs ?? {};
  return `sha256:${sha256Hex(
    canonicalizeJcs({
      tool: inputs.tool ?? null,
      action: inputs.action ?? null,
      target: inputs.target ?? null,
      inputs_digest: decision.trace.inputsDigest,
    }),
  )}`;
}

/**
 * Deterministic receipt payload for one Guard decision. Everything here is
 * derived from the decision (and module name); nothing is time- or
 * randomness-dependent.
 */
export function buildGuardDecisionReceiptPayload(
  decision: GuardDecision,
  module: string,
): Record<string, unknown> {
  if (typeof module !== "string" || module.trim().length === 0) {
    throw new Error("module must be a non-empty string");
  }
  return {
    source_schema: GUARD_DECISION_LOG_SCHEMA,
    module,
    verdict: decision.effect,
    requires_approval: decision.requiresApproval,
    rule_ids: [...decision.ruleIds].sort(),
    decisive_rule_id: decision.trace.decisiveRuleId,
    policy_version: decision.policyVersion,
    action_digest: computeGuardActionDigest(decision),
    inputs_digest: decision.trace.inputsDigest,
    trace_hash: decision.trace.traceHash,
    trace_id: decision.trace.traceId,
  };
}

/** Emit a canonical `dirgha.receipt/v1` receipt for one Guard decision. */
export function emitGuardDecisionReceipt(
  input: GuardDecisionReceiptInput,
): CanonicalReceipt {
  const payload = buildGuardDecisionReceiptPayload(input.decision, input.module);
  return signReceipt(payload, input.signer.privateKey, {
    keyId: input.signer.keyId,
    kind: GUARD_DECISION_RECEIPT_KIND,
    ...(input.issuedAt !== undefined ? { issuedAt: input.issuedAt } : {}),
    ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
  });
}

export interface GuardDecisionReceiptVerifyOptions extends ReceiptVerifyOptions {
  /** Bind the verified payload to this decision (verdict, rule ids, digests). */
  decision?: GuardDecision;
  /** Module name used when binding to a decision. Default "dirgha-cli". */
  module?: string;
}

/**
 * Offline-verify a Guard decision receipt. When `decision` is supplied the
 * payload is additionally bound to it, so a valid receipt for a different
 * verdict/rule set fails with `expected_mismatch`.
 */
export function verifyGuardDecisionReceipt(
  receipt: unknown,
  options: GuardDecisionReceiptVerifyOptions = {},
): ReceiptVerification {
  const { decision, module, ...receiptOptions } = options;
  const expected =
    decision !== undefined
      ? {
          ...(receiptOptions.expected ?? {}),
          ...buildGuardDecisionReceiptPayload(decision, module ?? "dirgha-cli"),
        }
      : receiptOptions.expected;
  const result = verifyReceipt(receipt, {
    ...receiptOptions,
    ...(expected !== undefined ? { expected } : {}),
  });
  if (!result.ok) return result;
  if (
    typeof receipt === "object" &&
    receipt !== null &&
    !Array.isArray(receipt) &&
    (receipt as Record<string, unknown>).kind !== GUARD_DECISION_RECEIPT_KIND
  ) {
    return { ...result, ok: false, reason: "unexpected_kind", state: "failed" };
  }
  return result;
}
