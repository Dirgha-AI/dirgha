import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PR_DOSSIER_KIND,
  PR_MERGE_DECISION_KIND,
  PR_REVIEW_KIND,
  PrReceiptError,
  buildPrDossierPayload,
  buildPrMergeDecisionPayload,
  buildPrReviewReceiptPayload,
  reviewArtifactSha256,
  signPrDossier,
  signPrMergeDecision,
  signPrReviewReceipt,
  summarizeFindings,
  verifyPrDossier,
  verifyPrMergeDecision,
  verifyPrReviewReceipt,
} from '../receipt.js';
import type { ReviewArtifact } from '../types.js';
import { isKnownReceiptKind, receiptKindBindingError, summarizeReceiptKind } from '../../receipts/kinds.js';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const ARTIFACT: ReviewArtifact = {
  version: 1,
  base: 'main',
  head: 'feat/eng-123',
  diffSha256: 'a'.repeat(64),
  files: [{ path: 'src/a.ts', hunks: 1, additions: 1, deletions: 1 }],
  steps: [],
  findings: [
    {
      id: 'f1',
      file: 'src/a.ts',
      line: 2,
      category: 'correctness',
      severity: 'high',
      confidence: 0.9,
      message: 'off by one',
      side: 'new',
    },
    {
      id: 'f2',
      file: 'src/a.ts',
      line: 3,
      category: 'style',
      severity: 'low',
      confidence: 0.5,
      message: 'naming',
      side: 'new',
    },
  ],
  summary: {
    files: 1,
    hunks: 1,
    findings: 2,
    bySeverity: { info: 0, low: 1, medium: 0, high: 1, critical: 0 },
    byCategory: { correctness: 1, security: 0, performance: 0, style: 1, docs: 0, tests: 0, other: 0 },
  },
};

const HEAD_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);

describe('PR review receipts', () => {
  it('builds a deterministic payload with findings summary and artifact digest', () => {
    const payload = buildPrReviewReceiptPayload({
      artifact: ARTIFACT,
      workItem: { source: 'linear', id: 'ENG-123', external_id: 'ENG-123', title: 'Fix parser' },
      repo: 'Dirgha-AI/dirgha',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      reviewer: { kind: 'model', name: 'reviewer-1', model: 'model-x', provider: 'provider-y' },
      costUsd: 0.12,
      issuedAt: '2026-12-27T13:00:00.000Z',
    });
    expect(payload.schema).toBe('dirgha.pr.review-receipt/v1');
    expect(payload.diff_sha256).toBe(ARTIFACT.diffSha256);
    expect(payload.artifact_sha256).toBe(reviewArtifactSha256(ARTIFACT));
    expect(payload.base_sha).toBe(BASE_SHA);
    expect(payload.head_sha).toBe(HEAD_SHA);
    expect(payload.findings).toEqual({
      total: 2,
      by_severity: { high: 1, low: 1 },
      by_category: { correctness: 1, style: 1 },
      open_high: 1,
      by_triage: { open: 2 },
    });
    expect(payload.work_item?.id).toBe('ENG-123');
    expect(summarizeFindings(ARTIFACT.findings).open_high).toBe(1);
  });

  it('signs and verifies offline, and detects tampering', () => {
    const { privatePem, publicPem } = keypair();
    const payload = buildPrReviewReceiptPayload({
      artifact: ARTIFACT,
      repo: 'Dirgha-AI/dirgha',
      reviewer: { kind: 'human', name: 'salik' },
      issuedAt: '2026-12-27T13:00:00.000Z',
    });
    const receipt = signPrReviewReceipt(payload, privatePem, { keyId: 'key-1' });
    expect(receipt.kind).toBe(PR_REVIEW_KIND);
    const verified = verifyPrReviewReceipt(receipt, { publicKey: publicPem, keyId: 'key-1' });
    expect(verified.ok).toBe(true);
    expect(verified.kind).toBe('pr.review');
    expect(verified.payload?.artifact_sha256).toBe(payload.artifact_sha256);

    const withArtifact = verifyPrReviewReceipt(receipt, { publicKey: publicPem, artifact: ARTIFACT });
    expect(withArtifact.ok).toBe(true);

    const wrongArtifact: ReviewArtifact = { ...ARTIFACT, diffSha256: 'c'.repeat(64) };
    const mismatch = verifyPrReviewReceipt(receipt, { publicKey: publicPem, artifact: wrongArtifact });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toBe('artifact_digest_mismatch');

    const tampered = { ...receipt, payload: { ...receipt.payload, repo: 'evil/repo' } };
    const tamperedResult = verifyPrReviewReceipt(tampered, { publicKey: publicPem });
    expect(tamperedResult.ok).toBe(false);
  });

  it('takes immutable base and head endpoints from the artifact when present', () => {
    const artifact = { ...ARTIFACT, baseSha: BASE_SHA, headSha: HEAD_SHA };
    const payload = buildPrReviewReceiptPayload({
      artifact, reviewer: { kind: 'agent', name: 'dirgha-b5' }, issuedAt: '2026-12-27T13:00:00.000Z',
    });
    expect(payload).toMatchObject({ base: 'main', base_sha: BASE_SHA, head: 'feat/eng-123', head_sha: HEAD_SHA });
  });

  it('rejects malformed inputs', () => {
    expect(() =>
      buildPrReviewReceiptPayload({ artifact: { ...ARTIFACT, version: 2 as never }, reviewer: { kind: 'human', name: 'a' } }),
    ).toThrow(PrReceiptError);
    expect(() =>
      buildPrReviewReceiptPayload({ artifact: ARTIFACT, reviewer: { kind: 'human', name: '' } }),
    ).toThrow('reviewer name is required');
  });
});

describe('PR merge decision receipts', () => {
  const gates = [
    { id: 'checks', status: 'pass' as const, detail: 'all required checks green on head' },
    { id: 'findings', status: 'pass' as const, detail: 'no open high findings' },
  ];

  it('builds, signs and verifies an allow decision', () => {
    const { privatePem, publicPem } = keypair();
    const payload = buildPrMergeDecisionPayload({
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      headSha: HEAD_SHA,
      base: 'main',
      verdict: 'allow',
      gates,
      approver: 'release-engineer',
      issuedAt: '2026-12-27T13:05:00.000Z',
    });
    expect(payload.head_sha).toBe(HEAD_SHA);
    const receipt = signPrMergeDecision(payload, privatePem, { keyId: 'key-1' });
    expect(receipt.kind).toBe(PR_MERGE_DECISION_KIND);
    const verified = verifyPrMergeDecision(receipt, { publicKey: publicPem });
    expect(verified.ok).toBe(true);
    expect(verified.payload?.verdict).toBe('allow');
  });

  it('refuses to allow with a failed gate and requires a reason to refuse', () => {
    expect(() =>
      buildPrMergeDecisionPayload({
        repo: 'Dirgha-AI/dirgha',
        pr: 500,
        headSha: HEAD_SHA,
        base: 'main',
        verdict: 'allow',
        gates: [{ id: 'checks', status: 'fail', detail: 'CI red' }],
      }),
    ).toThrow('Cannot allow a merge while a gate has failed');
    expect(() =>
      buildPrMergeDecisionPayload({
        repo: 'Dirgha-AI/dirgha',
        pr: 500,
        headSha: HEAD_SHA,
        base: 'main',
        verdict: 'refuse',
        gates: [],
      }),
    ).toThrow('refuse verdict requires at least one reason');
    const refused = buildPrMergeDecisionPayload({
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      headSha: HEAD_SHA,
      base: 'main',
      verdict: 'refuse',
      gates: [{ id: 'checks', status: 'fail', detail: 'CI red' }],
    });
    expect(refused.reasons).toEqual(['checks: CI red']);
  });

  it('rejects a tampered allow receipt with a failed gate', () => {
    const { privatePem, publicPem } = keypair();
    const payload = buildPrMergeDecisionPayload({
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      headSha: HEAD_SHA,
      base: 'main',
      verdict: 'allow',
      gates,
    });
    const receipt = signPrMergeDecision(payload, privatePem, { keyId: 'key-1' });
    const forged = {
      ...receipt,
      payload: { ...receipt.payload, gates: [{ id: 'checks', status: 'fail', detail: 'forged' }] },
    };
    expect(verifyPrMergeDecision(forged, { publicKey: publicPem }).ok).toBe(false);
  });
});

describe('PR dossier receipts and kind registry', () => {
  it('links review and merge receipts by digest and verifies', () => {
    const { privatePem, publicPem } = keypair();
    const reviewPayload = buildPrReviewReceiptPayload({
      artifact: ARTIFACT,
      repo: 'Dirgha-AI/dirgha',
      reviewer: { kind: 'model', name: 'reviewer-1' },
      issuedAt: '2026-12-27T13:00:00.000Z',
    });
    const reviewReceipt = signPrReviewReceipt(reviewPayload, privatePem, { keyId: 'key-1' });
    const mergePayload = buildPrMergeDecisionPayload({
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      headSha: HEAD_SHA,
      base: 'main',
      verdict: 'allow',
      gates: [{ id: 'checks', status: 'pass', detail: 'green' }],
      reviewReceipt,
      issuedAt: '2026-12-27T13:05:00.000Z',
    });
    const mergeReceipt = signPrMergeDecision(mergePayload, privatePem, { keyId: 'key-1' });
    const dossierPayload = buildPrDossierPayload({
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      headSha: HEAD_SHA,
      verdict: 'allow',
      plan: { branch: 'eng-123-fix-parser' },
      reviewReceipt,
      mergeDecisionReceipt: mergeReceipt,
      evidence: [{ name: 'tests.log', sha256: 'd'.repeat(64) }],
      issuedAt: '2026-12-27T13:06:00.000Z',
    });
    expect(dossierPayload.review_receipt_sha256).toBe(reviewReceipt.payload_sha256);
    expect(dossierPayload.merge_decision_receipt_sha256).toBe(mergeReceipt.payload_sha256);
    expect(dossierPayload.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
    const dossier = signPrDossier(dossierPayload, privatePem, { keyId: 'key-1' });
    expect(dossier.kind).toBe(PR_DOSSIER_KIND);
    const verified = verifyPrDossier(dossier, { publicKey: publicPem });
    expect(verified.ok).toBe(true);
    expect(verified.payload?.verdict).toBe('allow');
  });

  it('registers the three PR kinds with payload markers and summaries', () => {
    expect(isKnownReceiptKind('pr.review')).toBe(true);
    expect(isKnownReceiptKind('pr.merge.decision')).toBe(true);
    expect(isKnownReceiptKind('pr.dossier')).toBe(true);
    expect(receiptKindBindingError('pr.review', { schema: 'wrong' })).toBe('kind_payload_mismatch');
    expect(receiptKindBindingError('pr.review', { schema: 'dirgha.pr.review-receipt/v1' })).toBeNull();
    const summary = summarizeReceiptKind('pr.merge.decision', {
      schema: 'dirgha.pr.merge-decision/v1',
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      head_sha: HEAD_SHA,
      verdict: 'allow',
      gates: [{ id: 'checks', status: 'pass', detail: 'ok' }],
      reasons: [],
    });
    expect(summary?.title).toBe('PR merge decision');
    expect(summary?.summary).toMatchObject({ repo: 'Dirgha-AI/dirgha', pr: 500, verdict: 'allow', gates: 1, failed_gates: 0 });
  });
});
