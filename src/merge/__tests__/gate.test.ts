import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  defaultRequiredApprovals,
  evaluateMergeGate,
  scanDiffForSecrets,
  type MergeGateInput,
} from '../gate.js';
import type { ReviewArtifact } from '../../pr/types.js';

const HEAD = 'b'.repeat(40);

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

const ARTIFACT: ReviewArtifact = {
  version: 1,
  base: 'main',
  head: 'feat/x',
  diffSha256: createHash('sha256').update(DIFF).digest('hex'),
  files: [{ path: 'src/a.ts', hunks: 1, additions: 1, deletions: 1 }],
  steps: [],
  findings: [
    { id: 'f1', file: 'src/a.ts', line: 2, category: 'style', severity: 'low', confidence: 0.5, message: 'naming', side: 'new' },
  ],
  summary: {
    files: 1,
    hunks: 1,
    findings: 1,
    bySeverity: { info: 0, low: 1, medium: 0, high: 0, critical: 0 },
    byCategory: { correctness: 0, security: 0, performance: 0, style: 1, docs: 0, tests: 0, other: 0 },
  },
};

function baseInput(overrides: Partial<MergeGateInput> = {}): MergeGateInput {
  return {
    repo: 'Dirgha-AI/dirgha',
    pr: 500,
    author: 'dirgha-agent',
    base: 'main',
    headSha: HEAD,
    mergeable: 'MERGEABLE',
    isDraft: false,
    checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    reviews: [{ author: 'salik', state: 'APPROVED', commitId: HEAD }],
    files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts' }],
    diffText: DIFF,
    reviewArtifact: ARTIFACT,
    independentReviewer: { name: 'reviewer-1', model: 'model-x' },
    riskTier: 'medium',
    policyDecision: { verdict: 'allow' },
    ...overrides,
  };
}

describe('merge gate', () => {
  it('allows a clean PR with every gate passing', () => {
    const result = evaluateMergeGate(baseInput());
    expect(result.verdict).toBe('allow');
    expect(result.reasons).toEqual([]);
    expect(result.requiredApprovals).toBe(1);
    expect(result.gates.find((gate) => gate.id === 'checks_green_on_head')?.status).toBe('pass');
    expect(result.gates.find((gate) => gate.id === 'approvals_bound_to_head')?.status).toBe('pass');
  });

  it('refuses a review artifact whose diff digest does not match the PR diff', () => {
    const stale = { ...ARTIFACT, diffSha256: 'a'.repeat(64) };
    const result = evaluateMergeGate(baseInput({ reviewArtifact: stale }));
    expect(result.verdict).toBe('refuse');
    const gate = result.gates.find((entry) => entry.id === 'no_open_high_findings');
    expect(gate?.status).toBe('fail');
    expect(gate?.detail).toContain('does not match the PR diff');
  });

  it('refuses pending, skipped, cancelled and failed checks', () => {
    for (const check of [
      { name: 'ci', status: 'in_progress', conclusion: null },
      { name: 'ci', status: 'queued', conclusion: null },
      { name: 'ci', status: 'completed', conclusion: 'skipped' },
      { name: 'ci', status: 'completed', conclusion: 'cancelled' },
      { name: 'ci', status: 'completed', conclusion: 'failure' },
    ]) {
      const result = evaluateMergeGate(baseInput({ checks: [check] }));
      expect(result.verdict).toBe('refuse');
      expect(result.reasons.join(' ')).toContain('checks_green_on_head');
    }
    expect(evaluateMergeGate(baseInput({ checks: [] })).verdict).toBe('refuse');
  });

  it('refuses open high or critical findings and a missing review artifact', () => {
    const high: ReviewArtifact = {
      ...ARTIFACT,
      findings: [{ ...ARTIFACT.findings[0]!, id: 'f2', severity: 'high' }],
    };
    const result = evaluateMergeGate(baseInput({ reviewArtifact: high }));
    expect(result.verdict).toBe('refuse');
    expect(result.reasons.join(' ')).toContain('no_open_high_findings');
    const missing = evaluateMergeGate(baseInput({ reviewArtifact: undefined }));
    expect(missing.verdict).toBe('refuse');
    expect(missing.reasons.join(' ')).toContain('no review artifact');
  });

  it('requires an independent reviewer who is not the author', () => {
    expect(evaluateMergeGate(baseInput({ independentReviewer: undefined })).verdict).toBe('refuse');
    const selfReview = evaluateMergeGate(baseInput({ independentReviewer: { name: 'dirgha-agent' } }));
    expect(selfReview.verdict).toBe('refuse');
    expect(selfReview.reasons.join(' ')).toContain('is the author');
  });

  it('binds approvals to the exact head SHA and applies risk-tier defaults', () => {
    const stale = evaluateMergeGate(baseInput({ reviews: [{ author: 'salik', state: 'APPROVED', commitId: 'c'.repeat(40) }] }));
    expect(stale.verdict).toBe('refuse');
    expect(stale.reasons.join(' ')).toContain('stale approval');

    const lowRisk = evaluateMergeGate(baseInput({ riskTier: 'low', reviews: [] }));
    expect(lowRisk.verdict).toBe('allow');
    expect(lowRisk.requiredApprovals).toBe(0);

    const highOne = evaluateMergeGate(baseInput({ riskTier: 'high' }));
    expect(highOne.verdict).toBe('refuse');
    expect(highOne.requiredApprovals).toBe(2);
    const highTwo = evaluateMergeGate(
      baseInput({
        riskTier: 'high',
        reviews: [
          { author: 'salik', state: 'APPROVED', commitId: HEAD },
          { author: 'reviewer-2', state: 'APPROVED', commitId: HEAD },
        ],
      }),
    );
    expect(highTwo.verdict).toBe('allow');
    expect(defaultRequiredApprovals('very_high')).toBe(2);
  });

  it('requires a changelog entry and scans added lines for secrets', () => {
    const noChangelog = evaluateMergeGate(baseInput({ files: [{ path: 'src/a.ts' }] }));
    expect(noChangelog.verdict).toBe('refuse');
    expect(noChangelog.reasons.join(' ')).toContain('CHANGELOG.md was not updated');

    const secretDiff = `${DIFF}+const key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n`;
    const secret = evaluateMergeGate(baseInput({ diffText: secretDiff }));
    expect(secret.verdict).toBe('refuse');
    expect(secret.reasons.join(' ')).toContain('secret_scan');
    expect(scanDiffForSecrets(secretDiff)).toHaveLength(1);
    expect(scanDiffForSecrets('-const key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n')).toHaveLength(0);
  });

  it('fails closed on draft, conflicting, bad head SHA and policy refusal', () => {
    expect(evaluateMergeGate(baseInput({ isDraft: true })).verdict).toBe('refuse');
    expect(evaluateMergeGate(baseInput({ mergeable: 'CONFLICTING' })).verdict).toBe('refuse');
    expect(evaluateMergeGate(baseInput({ headSha: 'not-a-sha' })).verdict).toBe('refuse');
    const refused = evaluateMergeGate(baseInput({ policyDecision: { verdict: 'refuse', reason: 'spend cap' } }));
    expect(refused.verdict).toBe('refuse');
    expect(refused.reasons.join(' ')).toContain('policy refuse: spend cap');
    const escalated = evaluateMergeGate(baseInput({ policyDecision: { verdict: 'escalate' } }));
    expect(escalated.verdict).toBe('refuse');
    const noPolicy = evaluateMergeGate(baseInput({ policyDecision: undefined }));
    expect(noPolicy.verdict).toBe('allow');
    expect(noPolicy.gates.find((gate) => gate.id === 'policy_gate')?.status).toBe('skip');
  });
});
