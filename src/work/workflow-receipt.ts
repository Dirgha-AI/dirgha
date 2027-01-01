/**
 * work/workflow-receipt.ts — signed `dirgha.receipt/v1` records for the
 * developer workflow.
 *
 * Two kinds, both deterministic payloads over the shared canonical signer:
 *   - `work.transition` — one state-machine transition (event, from → to,
 *                         actor, guards, run/PR/review/merge-decision refs);
 *   - `work.review`     — one review verdict (reviewer, verdict, head SHA,
 *                         optional review artifact digest).
 *
 * Each payload carries its own `schema` marker, so an offline verifier can
 * reject a receipt whose payload does not match the kind it claims.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CryptoKeyInput } from '../receipts/canonical.js';
import { signReceipt, verifyReceipt, type ReceiptVerifyOptions } from '../receipts/receipt.js';
import type { CanonicalReceipt, ReceiptVerification } from '../receipts/schema.js';
import type {
  WorkflowActor,
  WorkflowEvent,
  WorkflowGuardResult,
  WorkflowMergeDecisionRecord,
  WorkflowPullRequestRef,
  WorkflowReviewRecord,
  WorkflowReviewVerdict,
  WorkflowRunRef,
  WorkflowState,
} from './state-machine.js';

export const WORK_TRANSITION_KIND = 'work.transition' as const;
export const WORK_TRANSITION_SCHEMA = 'dirgha.work.transition/v1' as const;
export const WORK_REVIEW_KIND = 'work.review' as const;
export const WORK_REVIEW_SCHEMA = 'dirgha.work.review/v1' as const;

export interface WorkItemReceiptRef {
  id: string;
  source: string;
  external_id: string;
  title?: string;
}

export function workItemReceiptRef(item: {
  id: string;
  source: string;
  externalId: string;
  title?: string;
}): WorkItemReceiptRef {
  return {
    id: item.id,
    source: item.source,
    external_id: item.externalId,
    ...(item.title ? { title: item.title } : {}),
  };
}

export interface WorkTransitionPayload {
  schema: typeof WORK_TRANSITION_SCHEMA;
  work_item: WorkItemReceiptRef;
  event: WorkflowEvent;
  from: WorkflowState;
  to: WorkflowState;
  actor: WorkflowActor;
  guards: WorkflowGuardResult[];
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  review?: WorkflowReviewRecord;
  merge_decision?: WorkflowMergeDecisionRecord;
  reason?: string;
  previous_receipt_sha256?: string;
  issued_at: string;
}

export interface WorkTransitionPayloadInput {
  workItem: WorkItemReceiptRef;
  event: WorkflowEvent;
  from: WorkflowState;
  to: WorkflowState;
  actor: WorkflowActor;
  guards: readonly WorkflowGuardResult[];
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  review?: WorkflowReviewRecord;
  mergeDecision?: WorkflowMergeDecisionRecord;
  reason?: string;
  previousReceiptSha256?: string;
  issuedAt?: string;
}

export function buildWorkTransitionPayload(input: WorkTransitionPayloadInput): WorkTransitionPayload {
  if (!input.workItem || !input.workItem.id) {
    throw new Error('A work transition receipt requires a work item id.');
  }
  if (!input.actor || !input.actor.name) {
    throw new Error('A work transition receipt requires a named actor.');
  }
  const payload: WorkTransitionPayload = {
    schema: WORK_TRANSITION_SCHEMA,
    work_item: input.workItem,
    event: input.event,
    from: input.from,
    to: input.to,
    actor: input.actor,
    guards: input.guards.map((guard) => ({
      id: guard.id,
      passed: guard.passed,
      ...(guard.detail ? { detail: guard.detail } : {}),
    })),
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  if (input.run) payload.run = input.run;
  if (input.pr) payload.pr = input.pr;
  if (input.review) payload.review = input.review;
  if (input.mergeDecision) payload.merge_decision = input.mergeDecision;
  if (input.reason) payload.reason = input.reason;
  if (input.previousReceiptSha256) payload.previous_receipt_sha256 = input.previousReceiptSha256;
  return payload;
}

export function signWorkTransitionReceipt(
  payload: WorkTransitionPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: WORK_TRANSITION_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyWorkTransitionReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const payload = result.payload as Partial<WorkTransitionPayload> | undefined;
  if (!payload || payload.schema !== WORK_TRANSITION_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'work_transition_schema_mismatch' };
  }
  if (payload.to === 'done' && payload.from !== 'in_review') {
    return { ...result, ok: false, state: 'failed', reason: 'work_transition_done_without_review' };
  }
  return result;
}

export interface WorkReviewPayload {
  schema: typeof WORK_REVIEW_SCHEMA;
  work_item: WorkItemReceiptRef;
  reviewer: WorkflowActor;
  verdict: WorkflowReviewVerdict;
  run_id?: string;
  pr?: WorkflowPullRequestRef;
  artifact_sha256?: string;
  issued_at: string;
}

export interface WorkReviewPayloadInput {
  workItem: WorkItemReceiptRef;
  reviewer: WorkflowActor;
  verdict: WorkflowReviewVerdict;
  runId?: string;
  pr?: WorkflowPullRequestRef;
  artifactSha256?: string;
  issuedAt?: string;
}

export function buildWorkReviewPayload(input: WorkReviewPayloadInput): WorkReviewPayload {
  if (!input.workItem || !input.workItem.id) {
    throw new Error('A work review receipt requires a work item id.');
  }
  if (!input.reviewer || !input.reviewer.name) {
    throw new Error('A work review receipt requires a named reviewer.');
  }
  const payload: WorkReviewPayload = {
    schema: WORK_REVIEW_SCHEMA,
    work_item: input.workItem,
    reviewer: input.reviewer,
    verdict: input.verdict,
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  if (input.runId) payload.run_id = input.runId;
  if (input.pr) payload.pr = input.pr;
  if (input.artifactSha256) payload.artifact_sha256 = input.artifactSha256;
  return payload;
}

export function signWorkReviewReceipt(
  payload: WorkReviewPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: WORK_REVIEW_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyWorkReviewReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const payload = result.payload as Partial<WorkReviewPayload> | undefined;
  if (!payload || payload.schema !== WORK_REVIEW_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'work_review_schema_mismatch' };
  }
  return result;
}
