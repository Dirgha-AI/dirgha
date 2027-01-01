/**
 * pr/receipt.ts — signed, offline-verifiable receipts for the PR lifecycle.
 *
 * Three canonical `dirgha.receipt/v1` kinds bind the facts a reviewer and an
 * auditor need:
 *   - `pr.review`          — a review artifact (diff digest + findings) bound
 *                            to the work item, repo, base/head and reviewer;
 *   - `pr.merge.decision`  — the merge gate's verdict (allow/refuse) with
 *                            every gate result and the exact head SHA;
 *   - `pr.dossier`         — one envelope linking the work item, plan, review
 *                            receipt and merge decision receipt by digest.
 *
 * The payloads are deterministic (no wall-clock fields except `issued_at`,
 * which is supplied by the caller) so identical inputs produce identical
 * payload digests. Signing uses the shared Ed25519 canonical receipt signer;
 * verification uses the shared offline verifier.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from 'node:crypto';
import { canonicalizeJcs, payloadSha256 } from '../receipts/canonical.js';
import {
  signReceipt,
  verifyReceipt,
  type ReceiptVerifyOptions,
} from '../receipts/receipt.js';
import type { CanonicalReceipt, ReceiptVerification } from '../receipts/schema.js';
import type { CryptoKeyInput } from '../receipts/canonical.js';
import type { ReviewArtifact, ReviewFinding } from './types.js';
import { triageStateOf } from './triage.js';
import type { PrRiskScore } from './risk.js';

export const PR_REVIEW_RECEIPT_SCHEMA = 'dirgha.pr.review-receipt/v1' as const;
export const PR_MERGE_DECISION_SCHEMA = 'dirgha.pr.merge-decision/v1' as const;
export const PR_DOSSIER_SCHEMA = 'dirgha.pr.dossier/v1' as const;

export const PR_REVIEW_KIND = 'pr.review' as const;
export const PR_MERGE_DECISION_KIND = 'pr.merge.decision' as const;
export const PR_DOSSIER_KIND = 'pr.dossier' as const;

export interface PrWorkItemRef {
  source: string;
  id: string;
  external_id?: string;
  title?: string;
  url?: string;
}

export interface PrReviewer {
  kind: 'human' | 'model' | 'agent';
  name: string;
  model?: string;
  provider?: string;
}

export interface PrFindingsSummary {
  total: number;
  by_severity: Record<string, number>;
  by_category: Record<string, number>;
  /** Open high + critical findings (triaged findings do not block). */
  open_high: number;
  /** Finding counts per triage state. */
  by_triage: Record<string, number>;
}

/** Observe-mode auto-approval outcome recorded in a merge decision receipt. */
export interface PrAutoApprovalRecord {
  would_auto_approve: boolean;
  rules: Array<{ id: string; pass: boolean; detail: string }>;
}

export interface PrReviewReceiptPayload {
  schema: typeof PR_REVIEW_RECEIPT_SCHEMA;
  work_item?: PrWorkItemRef;
  repo?: string;
  base: string;
  head: string;
  base_sha?: string;
  head_sha?: string;
  diff_sha256: string;
  artifact_sha256: string;
  findings: PrFindingsSummary;
  reviewer: PrReviewer;
  cost_usd?: number;
  issued_at: string;
}

export interface PrReviewReceiptInput {
  artifact: ReviewArtifact;
  workItem?: PrWorkItemRef;
  repo?: string;
  baseSha?: string;
  headSha?: string;
  reviewer: PrReviewer;
  costUsd?: number;
  issuedAt?: string;
}

export interface MergeGateResult {
  id: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
}

export interface PrMergeDecisionPayload {
  schema: typeof PR_MERGE_DECISION_SCHEMA;
  repo: string;
  pr: number;
  head_sha: string;
  base: string;
  verdict: 'allow' | 'refuse';
  gates: MergeGateResult[];
  reasons: string[];
  review_receipt_sha256?: string;
  review_artifact_sha256?: string;
  work_item?: PrWorkItemRef;
  approver?: string;
  risk?: PrRiskScore;
  observe?: PrAutoApprovalRecord;
  issued_at: string;
}

export interface PrMergeDecisionInput {
  repo: string;
  pr: number;
  headSha: string;
  base: string;
  verdict: 'allow' | 'refuse';
  gates: MergeGateResult[];
  reasons?: string[];
  reviewReceipt?: CanonicalReceipt;
  reviewArtifactSha256?: string;
  workItem?: PrWorkItemRef;
  approver?: string;
  risk?: PrRiskScore;
  observe?: PrAutoApprovalRecord;
  issuedAt?: string;
}

export interface PrDossierPayload {
  schema: typeof PR_DOSSIER_SCHEMA;
  repo: string;
  pr: number;
  head_sha: string;
  verdict: 'allow' | 'refuse';
  work_item?: PrWorkItemRef;
  plan_sha256?: string;
  review_receipt_sha256: string;
  merge_decision_receipt_sha256: string;
  evidence: Array<{ name: string; sha256: string }>;
  issued_at: string;
}

export interface PrDossierInput {
  repo: string;
  pr: number;
  headSha: string;
  verdict: 'allow' | 'refuse';
  workItem?: PrWorkItemRef;
  plan?: unknown;
  reviewReceipt: CanonicalReceipt;
  mergeDecisionReceipt: CanonicalReceipt;
  evidence?: Array<{ name: string; sha256: string }>;
  issuedAt?: string;
}

export class PrReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrReceiptError';
  }
}

export function sha256HexOfText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Digest of a review artifact over its RFC 8785 canonical JSON. */
export function reviewArtifactSha256(artifact: ReviewArtifact): string {
  return sha256HexOfText(canonicalizeJcs(artifact));
}

export function summarizeFindings(findings: readonly ReviewFinding[]): PrFindingsSummary {
  const bySeverity: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const byTriage: Record<string, number> = {};
  let openHigh = 0;
  for (const finding of findings) {
    bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
    byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
    const triage = triageStateOf(finding);
    byTriage[triage] = (byTriage[triage] ?? 0) + 1;
    if (triage === 'open' && (finding.severity === 'high' || finding.severity === 'critical')) openHigh += 1;
  }
  return {
    total: findings.length,
    by_severity: bySeverity,
    by_category: byCategory,
    open_high: openHigh,
    by_triage: byTriage,
  };
}

export function buildPrReviewReceiptPayload(input: PrReviewReceiptInput): PrReviewReceiptPayload {
  const { artifact } = input;
  if (!artifact || artifact.version !== 1 || typeof artifact.diffSha256 !== 'string') {
    throw new PrReceiptError('A version-1 review artifact with diffSha256 is required.');
  }
  if (!input.reviewer || !input.reviewer.name) {
    throw new PrReceiptError('A reviewer name is required.');
  }
  const payload: PrReviewReceiptPayload = {
    schema: PR_REVIEW_RECEIPT_SCHEMA,
    base: artifact.base,
    head: artifact.head,
    ...(artifact.baseSha || input.baseSha ? { base_sha: input.baseSha ?? artifact.baseSha } : {}),
    diff_sha256: artifact.diffSha256,
    artifact_sha256: reviewArtifactSha256(artifact),
    findings: summarizeFindings(artifact.findings),
    reviewer: input.reviewer,
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  if (input.workItem) payload.work_item = input.workItem;
  if (input.repo) payload.repo = input.repo;
  if (input.headSha ?? artifact.headSha) payload.head_sha = input.headSha ?? artifact.headSha;
  if (input.costUsd !== undefined) payload.cost_usd = input.costUsd;
  return payload;
}

export function signPrReviewReceipt(
  payload: PrReviewReceiptPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: PR_REVIEW_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyPrReviewReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions & { artifact?: ReviewArtifact } = {},
): ReceiptVerification {
  const { artifact, ...verifyOptions } = options;
  const result = verifyReceipt(receipt, verifyOptions);
  if (!result.ok) return result;
  const payload = result.payload as Partial<PrReviewReceiptPayload> | undefined;
  if (!payload || payload.schema !== PR_REVIEW_RECEIPT_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'pr_review_schema_mismatch' };
  }
  if (artifact) {
    const expected = reviewArtifactSha256(artifact);
    if (payload.artifact_sha256 !== expected) {
      return { ...result, ok: false, state: 'failed', reason: 'artifact_digest_mismatch' };
    }
    if (payload.diff_sha256 !== artifact.diffSha256) {
      return { ...result, ok: false, state: 'failed', reason: 'diff_digest_mismatch' };
    }
  }
  return result;
}

export function buildPrMergeDecisionPayload(input: PrMergeDecisionInput): PrMergeDecisionPayload {
  if (!input.repo) throw new PrReceiptError('repo is required.');
  if (!Number.isInteger(input.pr) || input.pr < 1) throw new PrReceiptError('pr must be a positive integer.');
  if (!/^[0-9a-f]{40}$/i.test(input.headSha)) {
    throw new PrReceiptError('headSha must be a 40-character commit SHA.');
  }
  if (input.verdict !== 'allow' && input.verdict !== 'refuse') {
    throw new PrReceiptError("verdict must be 'allow' or 'refuse'.");
  }
  const failed = input.gates.filter((gate) => gate.status === 'fail');
  const reasons =
    input.reasons && input.reasons.length > 0
      ? [...input.reasons]
      : failed.map((gate) => `${gate.id}: ${gate.detail}`);
  if (input.verdict === 'allow' && failed.length > 0) {
    throw new PrReceiptError('Cannot allow a merge while a gate has failed.');
  }
  if (input.verdict === 'refuse' && reasons.length === 0) {
    throw new PrReceiptError('A refuse verdict requires at least one reason.');
  }
  const payload: PrMergeDecisionPayload = {
    schema: PR_MERGE_DECISION_SCHEMA,
    repo: input.repo,
    pr: input.pr,
    head_sha: input.headSha.toLowerCase(),
    base: input.base,
    verdict: input.verdict,
    gates: input.gates.map((gate) => ({ id: gate.id, status: gate.status, detail: gate.detail })),
    reasons,
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  if (input.reviewReceipt) payload.review_receipt_sha256 = payloadSha256(input.reviewReceipt.payload);
  if (input.reviewArtifactSha256) payload.review_artifact_sha256 = input.reviewArtifactSha256;
  if (input.workItem) payload.work_item = input.workItem;
  if (input.approver) payload.approver = input.approver;
  if (input.risk) payload.risk = input.risk;
  if (input.observe) payload.observe = input.observe;
  return payload;
}

export function signPrMergeDecision(
  payload: PrMergeDecisionPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: PR_MERGE_DECISION_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyPrMergeDecision(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const payload = result.payload as Partial<PrMergeDecisionPayload> | undefined;
  if (!payload || payload.schema !== PR_MERGE_DECISION_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'pr_merge_schema_mismatch' };
  }
  if (payload.verdict === 'allow' && (payload.gates ?? []).some((gate) => gate.status === 'fail')) {
    return { ...result, ok: false, state: 'failed', reason: 'allow_with_failed_gate' };
  }
  return result;
}

export function buildPrDossierPayload(input: PrDossierInput): PrDossierPayload {
  if (!input.reviewReceipt || !input.mergeDecisionReceipt) {
    throw new PrReceiptError('reviewReceipt and mergeDecisionReceipt are required.');
  }
  const payload: PrDossierPayload = {
    schema: PR_DOSSIER_SCHEMA,
    repo: input.repo,
    pr: input.pr,
    head_sha: input.headSha.toLowerCase(),
    verdict: input.verdict,
    review_receipt_sha256: payloadSha256(input.reviewReceipt.payload),
    merge_decision_receipt_sha256: payloadSha256(input.mergeDecisionReceipt.payload),
    evidence: input.evidence ?? [],
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  if (input.workItem) payload.work_item = input.workItem;
  if (input.plan !== undefined) payload.plan_sha256 = sha256HexOfText(canonicalizeJcs(input.plan));
  return payload;
}

export function signPrDossier(
  payload: PrDossierPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: PR_DOSSIER_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyPrDossier(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const payload = result.payload as Partial<PrDossierPayload> | undefined;
  if (!payload || payload.schema !== PR_DOSSIER_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'pr_dossier_schema_mismatch' };
  }
  return result;
}
