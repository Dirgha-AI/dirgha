/**
 * Knowledge-work decision receipts — signed, offline-verifiable records of
 * decisions taken on work items (triage, priority, scope, customer requests).
 *
 * Built on the existing `dirgha.decision-receipt/1` schema and EvidenceLedger:
 * the action being decided is digested with JCS + SHA-256, the decision
 * (ALLOW, DENY, INDETERMINATE, ESCALATE), reason code, rationale and actor
 * are recorded in the signed policy block, and the receipt is appended to
 * the workspace evidence ledger. A valid signature proves integrity and
 * authorship, not that the decision was correct.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from 'node:crypto';
import { canonicalizeJcs, sha256Hex } from '../evidence/canonical.js';
import {
  DECISION_RECEIPT_SCHEMA,
  verifyReceipt,
  type DecisionReceipt,
  type DecisionReceiptInput,
  type ReceiptVerificationResult,
} from '../evidence/decision-receipt.js';
import type { EvidenceLedger } from '../evidence/ledger.js';
import type { EvidenceReference } from '../modules/contracts.js';
import type { Decision } from '../modules/decisions.js';

export const WORK_DECISION_POLICY_KIND = 'work.decision' as const;

export const WORK_DECISION_VALUES: readonly Decision[] = ['ALLOW', 'DENY', 'INDETERMINATE', 'ESCALATE'];

export interface WorkDecisionInput {
  /** Stable id for the decision action, e.g. `triage:local-1:2026-12-27`. */
  actionId: string;
  /** Work item the decision applies to, e.g. `local-1` or `ENG-123`. */
  workItemId: string;
  /** Provider-native id (e.g. `local-1`, `ENG-123`) so bare-id filters match. */
  workItemExternalId?: string;
  decision: Decision;
  /** Machine-readable reason, e.g. `triage.accept`, `priority.set`, `scope.defer`. */
  reasonCode: string;
  rationale?: string;
  /** What is being decided, e.g. "Move to in_progress and assign to Dirgha". */
  proposedAction?: string;
  /** Who decided (recorded in the signed policy block; default `dirgha`). */
  actor?: string;
  policy?: Record<string, unknown>;
  approvals?: readonly unknown[];
  obligations?: readonly unknown[];
  evidenceRefs?: readonly EvidenceReference[];
  issuedAt?: string;
  receiptId?: string;
}

export interface WorkDecisionAction {
  kind: typeof WORK_DECISION_POLICY_KIND;
  actionId: string;
  workItemId: string;
  proposedAction: string;
}

export interface WorkDecisionKey {
  privateKey: string | KeyObject;
  keyId: string;
}

export interface WorkDecisionSummary {
  receiptId: string | null;
  actionId: string;
  workItemId: string | null;
  workItemExternalId: string | null;
  decision: Decision;
  reasonCode: string;
  rationale: string | null;
  proposedAction: string | null;
  actor: string | null;
  issuedAt: string;
  issuer: string | null;
  keyId: string | null;
}

export interface WorkDecisionFilter {
  workItemId?: string;
  decision?: Decision;
}

export interface WorkDecisionVerificationFailure {
  index: number;
  receiptId: string | null;
  errors: string[];
}

export interface WorkDecisionVerification {
  ok: boolean;
  verified: number;
  failures: WorkDecisionVerificationFailure[];
}

export function workDecisionActionDigest(
  input: Pick<WorkDecisionInput, 'actionId' | 'workItemId' | 'proposedAction'>,
): string {
  const action: WorkDecisionAction = {
    kind: WORK_DECISION_POLICY_KIND,
    actionId: input.actionId,
    workItemId: input.workItemId,
    proposedAction: input.proposedAction ?? '',
  };
  return `sha256:${sha256Hex(canonicalizeJcs(action))}`;
}

export function buildWorkDecisionReceiptInput(input: WorkDecisionInput): DecisionReceiptInput {
  if (typeof input.actionId !== 'string' || input.actionId.trim().length === 0) {
    throw new Error('Work decision requires a non-empty actionId.');
  }
  if (typeof input.workItemId !== 'string' || input.workItemId.trim().length === 0) {
    throw new Error('Work decision requires a non-empty workItemId.');
  }
  if (typeof input.reasonCode !== 'string' || input.reasonCode.trim().length === 0) {
    throw new Error('Work decision requires a non-empty reasonCode.');
  }
  if (!WORK_DECISION_VALUES.includes(input.decision)) {
    throw new Error(`Work decision must be one of ${WORK_DECISION_VALUES.join(', ')}.`);
  }
  const policy: Record<string, unknown> = {
    ...(input.policy ?? {}),
    kind: WORK_DECISION_POLICY_KIND,
    workItemId: input.workItemId,
    ...(input.workItemExternalId ? { workItemExternalId: input.workItemExternalId } : {}),
    actor: input.actor ?? 'dirgha',
    ...(input.rationale ? { rationale: input.rationale } : {}),
    ...(input.proposedAction ? { proposedAction: input.proposedAction } : {}),
  };
  const receiptId =
    input.receiptId ??
    `work-decision-${sha256Hex(
      canonicalizeJcs({
        actionId: input.actionId,
        workItemId: input.workItemId,
        decision: input.decision,
        reasonCode: input.reasonCode,
      }),
    ).slice(0, 24)}`;
  return {
    receiptId,
    actionId: input.actionId,
    actionDigest: workDecisionActionDigest(input),
    decision: input.decision,
    reasonCode: input.reasonCode,
    policy,
    approvals: input.approvals ?? [],
    obligations: input.obligations ?? [],
    evidenceRefs: input.evidenceRefs ?? [],
    ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  };
}

export async function recordWorkDecision(
  ledger: EvidenceLedger,
  input: WorkDecisionInput,
  key: WorkDecisionKey,
): Promise<DecisionReceipt> {
  return ledger.append(buildWorkDecisionReceiptInput(input), key.privateKey, key.keyId);
}

export function isWorkDecisionReceipt(receipt: unknown): receipt is DecisionReceipt {
  if (!receipt || typeof receipt !== 'object') return false;
  const candidate = receipt as Partial<DecisionReceipt>;
  if (candidate.schema !== DECISION_RECEIPT_SCHEMA) return false;
  const policy = candidate.policy;
  return Boolean(policy && typeof policy === 'object' && (policy as Record<string, unknown>).kind === WORK_DECISION_POLICY_KIND);
}

export function workDecisionSummary(receipt: DecisionReceipt): WorkDecisionSummary {
  const policy = (receipt.policy ?? {}) as Record<string, unknown>;
  const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  return {
    receiptId: receipt.receiptId ?? null,
    actionId: receipt.actionId,
    workItemId: text(policy.workItemId),
    workItemExternalId: text(policy.workItemExternalId),
    decision: receipt.decision,
    reasonCode: receipt.reasonCode,
    rationale: text(policy.rationale),
    proposedAction: text(policy.proposedAction),
    actor: text(policy.actor),
    issuedAt: receipt.issuedAt,
    issuer: receipt.issuer,
    keyId: receipt.signature?.kid ?? null,
  };
}

export async function listWorkDecisions(
  ledger: EvidenceLedger,
  filter: WorkDecisionFilter = {},
): Promise<DecisionReceipt[]> {
  const receipts = await ledger.read();
  return receipts.filter((receipt) => {
    if (!isWorkDecisionReceipt(receipt)) return false;
    const policy = receipt.policy as Record<string, unknown>;
    if (
      filter.workItemId !== undefined &&
      policy.workItemId !== filter.workItemId &&
      policy.workItemExternalId !== filter.workItemId
    ) {
      return false;
    }
    if (filter.decision !== undefined && receipt.decision !== filter.decision) return false;
    return true;
  });
}

export function verifyWorkDecisionReceipt(
  receipt: unknown,
  publicKey: string | KeyObject,
): ReceiptVerificationResult {
  const result = verifyReceipt(receipt, publicKey);
  if (!result.ok) return result;
  if (!isWorkDecisionReceipt(receipt)) {
    return { ok: false, errors: ['not a work decision receipt'] };
  }
  return result;
}

export function verifyWorkDecisions(
  receipts: readonly unknown[],
  publicKey: string | KeyObject,
): WorkDecisionVerification {
  const failures: WorkDecisionVerificationFailure[] = [];
  let verified = 0;
  receipts.forEach((receipt, index) => {
    const result = verifyWorkDecisionReceipt(receipt, publicKey);
    if (result.ok) {
      verified += 1;
      return;
    }
    const candidate = receipt && typeof receipt === 'object' ? (receipt as Partial<DecisionReceipt>) : {};
    failures.push({
      index,
      receiptId: typeof candidate.receiptId === 'string' ? candidate.receiptId : null,
      errors: result.errors,
    });
  });
  return { ok: failures.length === 0, verified, failures };
}
