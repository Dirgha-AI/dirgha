/**
 * work/workflow-engine.ts — apply work-item lifecycle transitions with
 * signed receipts and a durable journal, against any tracker connector.
 *
 * `applyWorkflowTransition` is the one write path: read the item and the
 * journal, fold the current workflow facts, evaluate the transition, emit a
 * signed `dirgha.receipt/v1` (`work.transition`) or a `work.review`, append
 * the journal, and only then mirror the new state into the tracker
 * provider. Dry-run (the default) evaluates and writes nothing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CryptoKeyInput } from '../receipts/canonical.js';
import type { CanonicalReceipt } from '../receipts/schema.js';
import {
  buildPrMergeDecisionPayload,
  signPrMergeDecision,
  type MergeGateResult,
} from '../pr/receipt.js';
import {
  evaluateWorkflowTransition,
  normalizeWorkflowState,
  type WorkflowActor,
  type WorkflowEvent,
  type WorkflowFacts,
  type WorkflowMergeDecisionRecord,
  type WorkflowPullRequestRef,
  type WorkflowReviewRecord,
  type WorkflowReviewVerdict,
  type WorkflowRunRef,
  type WorkflowState,
  type WorkflowTransitionEvaluation,
} from './state-machine.js';
import {
  WORKFLOW_JOURNAL_SCHEMA,
  appendWorkflowJournal,
  foldWorkflowJournal,
  readWorkflowJournal,
  writeWorkflowReceipt,
  type WorkflowJournalEntry,
} from './workflow-journal.js';
import {
  buildWorkReviewPayload,
  buildWorkTransitionPayload,
  signWorkReviewReceipt,
  signWorkTransitionReceipt,
  workItemReceiptRef,
  type WorkItemReceiptRef,
} from './workflow-receipt.js';
import type { WorkItemProvider } from './types.js';

export interface WorkflowSigningKey {
  privateKey: CryptoKeyInput;
  keyId: string;
}

export interface ApplyWorkflowTransitionOptions {
  provider: WorkItemProvider;
  cwd: string;
  itemId: string;
  event: WorkflowEvent;
  actor: WorkflowActor;
  to?: WorkflowState;
  reason?: string;
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  review?: WorkflowReviewRecord;
  mergeDecision?: WorkflowMergeDecisionRecord;
  key: WorkflowSigningKey;
  /** Write the receipt, journal and provider state. Default false (dry run). */
  apply?: boolean;
  now?: () => Date;
}

export interface ApplyWorkflowTransitionResult {
  applied: boolean;
  dry_run: boolean;
  evaluation: WorkflowTransitionEvaluation;
  work_item: WorkItemReceiptRef;
  state: WorkflowState;
  receipt?: CanonicalReceipt;
  receipt_file?: string;
  entry?: WorkflowJournalEntry;
}

function evidenceReviewFor(
  event: WorkflowEvent,
  facts: WorkflowFacts,
  explicit: WorkflowReviewRecord | undefined,
): WorkflowReviewRecord | undefined {
  if (explicit) return explicit;
  const reviews = facts.reviews ?? [];
  if (event === 'changes_requested') return reviews.at(-1);
  if (event === 'merge' && facts.pr) {
    const head = facts.pr.head_sha.toLowerCase();
    return [...reviews]
      .reverse()
      .find(
        (review) =>
          review.verdict === 'approve' && (!review.head_sha || review.head_sha.toLowerCase() === head),
      );
  }
  return undefined;
}

/** Evaluate and (with `apply: true`) persist one state-machine transition. */
export async function applyWorkflowTransition(
  options: ApplyWorkflowTransitionOptions,
): Promise<ApplyWorkflowTransitionResult> {
  const item = await options.provider.get(options.itemId);
  const ref = workItemReceiptRef(item);
  const projection = foldWorkflowJournal(await readWorkflowJournal(options.cwd), item.id);
  const currentState = projection.state ?? normalizeWorkflowState(item.status);
  const facts: WorkflowFacts = {
    run: options.run ?? projection.run,
    pr: options.pr ?? projection.pr,
    reviews: projection.reviews,
    merge_decision: options.mergeDecision ?? projection.merge_decision,
  };
  const evaluation = evaluateWorkflowTransition({
    item: { ...item, status: currentState },
    event: options.event,
    actor: options.actor,
    ...(options.to !== undefined ? { to: options.to } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    facts,
  });
  const base = { evaluation, work_item: ref, state: currentState };
  if (!evaluation.allowed) {
    return { ...base, applied: false, dry_run: options.apply !== true };
  }
  const now = options.now ? options.now() : new Date();
  const usedReview = evidenceReviewFor(options.event, facts, options.review);
  const payload = buildWorkTransitionPayload({
    workItem: ref,
    event: options.event,
    from: evaluation.from,
    to: evaluation.to,
    actor: options.actor,
    guards: evaluation.guards,
    ...(facts.run ? { run: facts.run } : {}),
    ...(facts.pr ? { pr: facts.pr } : {}),
    ...(usedReview ? { review: usedReview } : {}),
    ...(facts.merge_decision ? { mergeDecision: facts.merge_decision } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    ...(projection.last_receipt_sha256
      ? { previousReceiptSha256: projection.last_receipt_sha256 }
      : {}),
    issuedAt: now.toISOString(),
  });
  if (options.apply !== true) {
    return { ...base, applied: false, dry_run: true, state: evaluation.to };
  }
  const receipt = signWorkTransitionReceipt(payload, options.key.privateKey, {
    keyId: options.key.keyId,
    issuedAt: payload.issued_at,
  });
  const receiptFile = await writeWorkflowReceipt(options.cwd, receipt);
  const entry: WorkflowJournalEntry = {
    schema: WORKFLOW_JOURNAL_SCHEMA,
    at: now.toISOString(),
    work_item: ref,
    event: options.event,
    from: evaluation.from,
    to: evaluation.to,
    actor: options.actor,
    ...(facts.run ? { run: facts.run } : {}),
    ...(facts.pr ? { pr: facts.pr } : {}),
    ...(usedReview ? { review: usedReview } : {}),
    ...(facts.merge_decision ? { merge_decision: facts.merge_decision } : {}),
    receipt: {
      kind: receipt.kind,
      payload_sha256: receipt.payload_sha256,
      key_id: receipt.key_id,
      file: receiptFile,
    },
    ...(options.reason ? { reason: options.reason } : {}),
  };
  await appendWorkflowJournal(options.cwd, entry);
  await options.provider.update(item.id, {
    status: evaluation.to,
    comment: `workflow ${evaluation.from} → ${evaluation.to} (${options.event}) by ${options.actor.kind}:${options.actor.name} — receipt ${receipt.payload_sha256.slice(0, 12)}`,
  });
  return {
    ...base,
    applied: true,
    dry_run: false,
    state: evaluation.to,
    receipt,
    receipt_file: receiptFile,
    entry,
  };
}

export interface RecordWorkflowReviewOptions {
  provider: WorkItemProvider;
  cwd: string;
  itemId: string;
  reviewer: WorkflowActor;
  verdict: WorkflowReviewVerdict;
  headSha?: string;
  artifactSha256?: string;
  pr?: WorkflowPullRequestRef;
  key: WorkflowSigningKey;
  apply?: boolean;
  now?: () => Date;
}

export interface RecordWorkflowReviewResult {
  recorded: boolean;
  dry_run: boolean;
  work_item: WorkItemReceiptRef;
  state: WorkflowState;
  review: WorkflowReviewRecord;
  pr?: WorkflowPullRequestRef;
  receipt?: CanonicalReceipt;
  receipt_file?: string;
  entry?: WorkflowJournalEntry;
}

/** Record a review verdict (signed `work.review` receipt) on an item in review. */
export async function recordWorkflowReview(
  options: RecordWorkflowReviewOptions,
): Promise<RecordWorkflowReviewResult> {
  const item = await options.provider.get(options.itemId);
  const ref = workItemReceiptRef(item);
  const projection = foldWorkflowJournal(await readWorkflowJournal(options.cwd), item.id);
  const state = projection.state ?? normalizeWorkflowState(item.status);
  if (state !== 'in_review') {
    throw new Error(
      `Reviews can only be recorded on a work item that is in_review (item ${item.id} is '${state}').`,
    );
  }
  const pr = options.pr ?? projection.pr;
  const now = options.now ? options.now() : new Date();
  const reviewHeadSha = options.headSha ?? pr?.head_sha;
  const review: WorkflowReviewRecord = {
    reviewer: options.reviewer,
    verdict: options.verdict,
    ...(reviewHeadSha ? { head_sha: reviewHeadSha } : {}),
    ...(options.artifactSha256 ? { artifact_sha256: options.artifactSha256 } : {}),
    at: now.toISOString(),
  };
  const base = { work_item: ref, state, review, ...(pr ? { pr } : {}) };
  if (options.apply !== true) {
    return { ...base, recorded: false, dry_run: true };
  }
  const payload = buildWorkReviewPayload({
    workItem: ref,
    reviewer: options.reviewer,
    verdict: options.verdict,
    ...(projection.run?.id ? { runId: projection.run.id } : {}),
    ...(pr ? { pr } : {}),
    ...(options.artifactSha256 ? { artifactSha256: options.artifactSha256 } : {}),
    issuedAt: now.toISOString(),
  });
  const receipt = signWorkReviewReceipt(payload, options.key.privateKey, {
    keyId: options.key.keyId,
    issuedAt: payload.issued_at,
  });
  const receiptFile = await writeWorkflowReceipt(options.cwd, receipt);
  const entry: WorkflowJournalEntry = {
    schema: WORKFLOW_JOURNAL_SCHEMA,
    at: now.toISOString(),
    work_item: ref,
    event: 'review',
    from: state,
    to: state,
    actor: options.reviewer,
    ...(pr ? { pr } : {}),
    review,
    receipt: {
      kind: receipt.kind,
      payload_sha256: receipt.payload_sha256,
      key_id: receipt.key_id,
      file: receiptFile,
    },
  };
  await appendWorkflowJournal(options.cwd, entry);
  return {
    ...base,
    recorded: true,
    dry_run: false,
    receipt,
    receipt_file: receiptFile,
    entry,
  };
}

export interface MergeDecisionInput {
  workItem: WorkItemReceiptRef;
  repo: string;
  pr: number;
  headSha: string;
  base?: string;
  verdict: 'allow' | 'refuse';
  gates: readonly MergeGateResult[];
  reasons?: string[];
  approver?: string;
  key: WorkflowSigningKey;
  issuedAt?: string;
}

/** Sign a `pr.merge.decision` receipt (the merge receipt) for the workflow. */
export function signWorkflowMergeDecision(input: MergeDecisionInput): CanonicalReceipt {
  const payload = buildPrMergeDecisionPayload({
    repo: input.repo,
    pr: input.pr,
    headSha: input.headSha,
    base: input.base ?? 'main',
    verdict: input.verdict,
    gates: [...input.gates],
    ...(input.reasons && input.reasons.length > 0 ? { reasons: [...input.reasons] } : {}),
    workItem: {
      source: input.workItem.source,
      id: input.workItem.id,
      external_id: input.workItem.external_id,
      ...(input.workItem.title ? { title: input.workItem.title } : {}),
    },
    ...(input.approver ? { approver: input.approver } : {}),
    ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  });
  return signPrMergeDecision(payload, input.key.privateKey, {
    keyId: input.key.keyId,
    ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  });
}
