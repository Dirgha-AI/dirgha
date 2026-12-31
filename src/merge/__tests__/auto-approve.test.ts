import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AUTO_APPROVAL_LIMITS, evaluateAutoApproval } from '../auto-approve.js';
import { evaluateMergeGate } from '../gate.js';
import { scorePrRisk } from '../../pr/risk.js';
import type { ReviewArtifact } from '../../pr/types.js';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' export { x };',
  '',
].join('\n');
const HEAD = 'd'.repeat(40);

function artifact(overrides: Partial<ReviewArtifact> = {}): ReviewArtifact {
  return {
    version: 1,
    base: 'main',
    head: 'feat/x',
    diffSha256: createHash('sha256').update(DIFF).digest('hex'),
    files: [{ path: 'src/a.ts', hunks: 1, additions: 1, deletions: 1 }],
    steps: [],
    findings: [],
    summary: {
      files: 1,
      hunks: 1,
      findings: 0,
      bySeverity: { info: 0, low: 0, medium: 0, high: 0, critical: 0 },
      byCategory: { correctness: 0, security: 0, performance: 0, style: 0, docs: 0, tests: 0, other: 0 },
    },
    ...overrides,
  };
}

const greenChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];

describe('merge auto-approval rules', () => {
  it('auto-approves a small low-risk PR with green checks and no blocking findings', () => {
    const risk = scorePrRisk({ files: [{ path: 'src/a.ts', additions: 1, deletions: 1 }] });
    const evaluation = evaluateAutoApproval({
      risk,
      findings: [],
      checks: greenChecks,
      files: [{ path: 'src/a.ts', additions: 1, deletions: 1 }],
      hasReviewArtifact: true,
    });
    expect(evaluation.wouldAutoApprove).toBe(true);
    expect(evaluation.rules.map((rule) => [rule.id, rule.pass])).toEqual([
      ['risk_tier', true],
      ['no_open_high_findings', true],
      ['checks_green', true],
      ['diff_scope', true],
    ]);
  });

  it('refuses auto-approval for risk, findings, red checks, missing artifact or a big diff', () => {
    const low = scorePrRisk({ files: [{ path: 'src/a.ts' }] });
    const high = scorePrRisk({ files: [{ path: 'src/auth/session.ts' }] });
    const base = {
      risk: low,
      findings: [],
      checks: greenChecks,
      files: [{ path: 'src/a.ts', additions: 1, deletions: 1 }],
      hasReviewArtifact: true,
    };
    expect(evaluateAutoApproval({ ...base, risk: high }).rules.find((r) => r.id === 'risk_tier')?.pass).toBe(false);
    expect(
      evaluateAutoApproval({
        ...base,
        findings: [{ id: 'F1', file: 'src/a.ts', line: 1, category: 'security', severity: 'high', confidence: 0.9, message: '', side: 'new' }],
      }).wouldAutoApprove,
    ).toBe(false);
    expect(
      evaluateAutoApproval({
        ...base,
        checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
      }).rules.find((r) => r.id === 'checks_green')?.pass,
    ).toBe(false);
    expect(evaluateAutoApproval({ ...base, checks: [] }).wouldAutoApprove).toBe(false);
    expect(evaluateAutoApproval({ ...base, hasReviewArtifact: false }).wouldAutoApprove).toBe(false);
    expect(
      evaluateAutoApproval({
        ...base,
        files: [{ path: 'src/a.ts', additions: AUTO_APPROVAL_LIMITS.maxChangedLines + 1, deletions: 0 }],
      }).rules.find((r) => r.id === 'diff_scope')?.pass,
    ).toBe(false);
  });
});

describe('merge gate observe mode', () => {
  const input = {
    repo: 'Dirgha-AI/dirgha',
    pr: 9,
    author: 'dirgha-agent',
    base: 'main',
    headSha: HEAD,
    mergeable: 'MERGEABLE' as const,
    isDraft: false,
    checks: greenChecks,
    reviews: [{ author: 'salik', state: 'APPROVED', commitId: HEAD }],
    files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts', additions: 1, deletions: 1 }],
    diffText: DIFF,
    reviewArtifact: artifact(),
    independentReviewer: { name: 'reviewer-1' },
    riskTier: 'low' as const,
  };

  it('records the auto-approval outcome without changing the verdict', () => {
    const plain = evaluateMergeGate(input);
    expect(plain.observe).toBeUndefined();
    expect(plain.verdict).toBe('allow');
    expect(plain.risk.tier).toBe('low');

    const observed = evaluateMergeGate({ ...input, observe: true });
    expect(observed.verdict).toBe(plain.verdict);
    expect(observed.observe?.wouldAutoApprove).toBe(true);
    expect(observed.observe?.rules).toHaveLength(4);
  });

  it('refuses observe-mode approval when the artifact is not bound to the current diff', () => {
    for (const override of [
      { reviewArtifact: artifact({ diffSha256: '0'.repeat(64) }) },
      { diffText: undefined },
    ]) {
      const observed = evaluateMergeGate({ ...input, ...override, observe: true });
      expect(observed.verdict).toBe('refuse');
      expect(observed.gates.find((gate) => gate.id === 'no_open_high_findings')?.status).toBe('fail');
      expect(observed.observe?.wouldAutoApprove).toBe(false);
      expect(observed.observe?.rules.find((rule) => rule.id === 'no_open_high_findings')?.pass).toBe(false);
    }
  });

  it('reports would_auto_approve false when a blocking finding is open and respects triage', () => {
    const blocking = artifact({
      findings: [
        { id: 'F1', file: 'src/a.ts', line: 1, category: 'security', severity: 'high', confidence: 0.9, message: 'x', side: 'new' },
      ],
    });
    const observed = evaluateMergeGate({ ...input, reviewArtifact: blocking, observe: true });
    expect(observed.observe?.wouldAutoApprove).toBe(false);
    expect(observed.observe?.rules.find((rule) => rule.id === 'no_open_high_findings')?.pass).toBe(false);

    const dismissed = artifact({
      findings: [
        { id: 'F1', file: 'src/a.ts', line: 1, category: 'security', severity: 'high', confidence: 0.9, message: 'x', side: 'new', triage: 'dismissed' },
      ],
    });
    const afterTriage = evaluateMergeGate({ ...input, reviewArtifact: dismissed, observe: true });
    expect(afterTriage.verdict).toBe('allow');
    expect(afterTriage.observe?.wouldAutoApprove).toBe(true);
  });

  it('scores risk from changed paths and labels when no tier is forced', () => {
    const { riskTier: _omit, ...unspecified } = input;
    const evaluation = evaluateMergeGate({ ...unspecified, files: [{ path: 'src/auth/session.ts' }] });
    expect(evaluation.risk.tier).toBe('high');
    expect(evaluation.risk.reasons[0]).toMatchObject({ id: 'auth', file: 'src/auth/session.ts' });
    expect(evaluation.requiredApprovals).toBe(2);
  });
});
