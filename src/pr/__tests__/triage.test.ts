import { describe, expect, it } from 'vitest';
import { buildReviewArtifact } from '../review.js';
import {
  applyFindingTriage,
  countTriage,
  isBlockingFinding,
  parseTriageSpec,
  triageStateOf,
} from '../triage.js';
import { buildPrReviewReceiptPayload, summarizeFindings } from '../receipt.js';
import { evaluateMergeGate } from '../../merge/gate.js';
import { createHash } from 'node:crypto';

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

function artifact() {
  return buildReviewArtifact({
    diffText: DIFF,
    base: 'main',
    head: 'feat/x',
    findings: [
      { file: 'src/a.ts', line: 1, category: 'security', severity: 'high', confidence: 0.9, message: 'injection' },
      { file: 'src/a.ts', line: 2, category: 'style', severity: 'low', confidence: 0.5, message: 'naming' },
    ],
  });
}

describe('finding triage states', () => {
  it('parses a triage spec and rejects bad entries', () => {
    expect(parseTriageSpec('F1=dismissed, F2=acknowledged')).toEqual([
      { id: 'F1', state: 'dismissed' },
      { id: 'F2', state: 'acknowledged' },
    ]);
    expect(() => parseTriageSpec('F1=closed')).toThrow(/Invalid triage state/);
    expect(() => parseTriageSpec('F1')).toThrow(/Invalid --triage entry/);
    expect(() => parseTriageSpec(' , ')).toThrow(/at least one/);
  });

  it('moves findings through allowed transitions and counts states', () => {
    const open = artifact();
    expect(triageStateOf(open.findings[0]!)).toBe('open');
    const dismissed = applyFindingTriage(open, [{ id: 'F1', state: 'dismissed' }]);
    expect(dismissed.findings[0]!.triage).toBe('dismissed');
    expect(dismissed.summary.byTriage).toEqual({ open: 1, resolved: 0, dismissed: 1, acknowledged: 0 });
    expect(open.findings[0]!.triage).toBeUndefined();

    const acknowledged = applyFindingTriage(dismissed, [{ id: 'F1', state: 'open' }, { id: 'F1', state: 'acknowledged' }]);
    expect(acknowledged.findings[0]!.triage).toBe('acknowledged');
    const resolved = applyFindingTriage(acknowledged, [{ id: 'F1', state: 'resolved' }]);
    expect(triageStateOf(resolved.findings[0]!)).toBe('resolved');
  });

  it('rejects terminal transitions and unknown finding ids', () => {
    const dismissed = applyFindingTriage(artifact(), [{ id: 'F1', state: 'dismissed' }]);
    expect(() => applyFindingTriage(dismissed, [{ id: 'F1', state: 'acknowledged' }])).toThrow(/Cannot move/);
    expect(() => applyFindingTriage(dismissed, [{ id: 'F9', state: 'resolved' }])).toThrow(/Unknown finding/);
  });

  it('only open high/critical findings block and count as open_high', () => {
    const dismissed = applyFindingTriage(artifact(), [{ id: 'F1', state: 'dismissed' }]);
    expect(isBlockingFinding(dismissed.findings[0]!)).toBe(false);
    expect(isBlockingFinding(artifact().findings[0]!)).toBe(true);
    expect(isBlockingFinding(dismissed.findings[1]!)).toBe(false);

    const summary = summarizeFindings(dismissed.findings);
    expect(summary.open_high).toBe(0);
    expect(summary.by_triage).toEqual({ open: 1, dismissed: 1 });
    expect(countTriage(dismissed.findings).open).toBe(1);

    const payload = buildPrReviewReceiptPayload({
      artifact: dismissed,
      reviewer: { kind: 'human', name: 'reviewer-1' },
      issuedAt: '2026-12-31T00:00:00.000Z',
    });
    expect(payload.findings.open_high).toBe(0);
  });

  it('lets the merge gate allow a PR whose high finding was dismissed', () => {
    const head = 'c'.repeat(40);
    const base = {
      repo: 'Dirgha-AI/dirgha',
      pr: 7,
      author: 'dirgha-agent',
      base: 'main',
      headSha: head,
      mergeable: 'MERGEABLE',
      isDraft: false,
      checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      reviews: [{ author: 'salik', state: 'APPROVED', commitId: head }],
      files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts' }],
      diffText: DIFF,
      independentReviewer: { name: 'reviewer-1' },
      riskTier: 'medium',
    };
    const open = evaluateMergeGate({ ...base, reviewArtifact: { ...artifact(), diffSha256: createHash('sha256').update(DIFF).digest('hex') } });
    expect(open.verdict).toBe('refuse');
    expect(open.gates.find((gate) => gate.id === 'no_open_high_findings')?.status).toBe('fail');

    const dismissed = applyFindingTriage(artifact(), [{ id: 'F1', state: 'dismissed' }]);
    const allowed = evaluateMergeGate({
      ...base,
      reviewArtifact: { ...dismissed, diffSha256: createHash('sha256').update(DIFF).digest('hex') },
    });
    expect(allowed.verdict).toBe('allow');
    expect(allowed.gates.find((gate) => gate.id === 'no_open_high_findings')?.detail).toContain('1 triaged');
  });
});
