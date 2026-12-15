/**
 * Helpers for capturing governed tool metadata into canonical evidence.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { sha256Hex } from "../safety/lokahi-crypto.js";
import {
  createDecisionReceipt,
  type DecisionReceiptInput,
} from "./decision-receipt.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

export function receiptIdForToolCall(sessionId: string, toolCallId: string): string {
  return `dr_${sha256Hex(`${sessionId}:${toolCallId}`).slice(0, 24)}`;
}

/** Extract and validate canonical receipt inputs from ToolResult metadata. */
export function receiptInputsFromMetadata(
  metadata: unknown,
  receiptId: string,
): DecisionReceiptInput | null {
  if (!isRecord(metadata) || !isRecord(metadata.receiptInputs)) return null;
  const input = metadata.receiptInputs;
  const candidate: DecisionReceiptInput = {
    receiptId,
    actionId: input.actionId as string,
    actionDigest: input.actionDigest as string,
    decision: input.decision as DecisionReceiptInput["decision"],
    reasonCode: input.reasonCode as string,
    policy: input.policy as Record<string, unknown>,
    approvals: Array.isArray(input.approvals) ? input.approvals : [],
    obligations: Array.isArray(input.obligations) ? input.obligations : [],
    evidenceRefs: Array.isArray(input.evidenceRefs) ? input.evidenceRefs as DecisionReceiptInput["evidenceRefs"] : [],
    outcomeRef: isRecord(input.outcomeRef) ? input.outcomeRef as DecisionReceiptInput["outcomeRef"] : null,
    issuedAt: typeof input.issuedAt === "string" ? input.issuedAt : undefined,
  };
  if (!isDigest(candidate.actionDigest) || !candidate.actionId || !candidate.reasonCode) return null;
  try {
    createDecisionReceipt(candidate);
  } catch {
    return null;
  }
  return candidate;
}
