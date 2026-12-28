import { describe, expect, it } from 'vitest';
import { renderReviewComment, reviewPullRequest } from '../review.js';

const BODY = ['## Ticket', '- ID: local-1', '', '## Scope', '- src/work/**', '- CHANGELOG.md'].join('\n');

describe('loop deterministic review', () => {
  it('passes a scoped change with a test', () => {
    const verdict = reviewPullRequest({
      files: [
        { path: 'src/work/agent.ts', additions: 10, deletions: 2 },
        { path: 'src/work/__tests__/agent.test.ts', additions: 20, deletions: 0 },
        { path: 'CHANGELOG.md', additions: 2, deletions: 0 },
      ],
      diffText: 'diff --git a/src/work/agent.ts b/src/work/agent.ts\n+const x = 1;\n',
      body: BODY,
      labels: ['auto-merge', 'risk:low'],
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.autoMergeEligible).toBe(true);
    expect(verdict.findings).toEqual([]);
    expect(verdict.classification.risk).toBe('low');
  });

  it('fails out-of-scope paths, missing tests and founder-gate paths', () => {
    const verdict = reviewPullRequest({
      files: [
        { path: 'src/pr/ship.ts', additions: 5, deletions: 0 },
        { path: 'src/safety/policy.ts', additions: 1, deletions: 0 },
      ],
      diffText: 'diff --git a/src/pr/ship.ts b/src/pr/ship.ts\n+const x = 1;\n',
      body: BODY,
      labels: ['auto-merge'],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.outOfScope).toEqual(['src/pr/ship.ts', 'src/safety/policy.ts']);
    expect(verdict.missingTests).toBe(true);
    expect(verdict.findings.map((finding) => finding.rule)).toEqual(
      expect.arrayContaining(['scope_violation', 'tests_missing', 'founder_gate']),
    );
    expect(verdict.autoMergeEligible).toBe(false);
  });

  it('warns when no scope is declared and fails closed on model errors', () => {
    const noScope = reviewPullRequest({
      files: [{ path: 'docs/work-items.md', additions: 3, deletions: 0 }],
      diffText: '',
      body: 'no scope here',
      labels: ['auto-merge'],
    });
    expect(noScope.scopeDeclared).toBe(false);
    expect(noScope.ok).toBe(true);
    expect(noScope.autoMergeEligible).toBe(false);
    expect(noScope.findings.map((finding) => finding.rule)).toContain('scope_missing');

    const modelError = reviewPullRequest({
      files: [{ path: 'docs/work-items.md', additions: 3, deletions: 0 }],
      diffText: '',
      body: BODY,
      labels: ['auto-merge'],
      modelReview: { ran: true, findings: 0, high: 0, error: 'HTTP 500' },
    });
    expect(modelError.ok).toBe(false);
    expect(modelError.findings.map((finding) => finding.rule)).toContain('model_review_error');
  });

  it('renders a review comment with findings', () => {
    const verdict = reviewPullRequest({
      files: [{ path: 'src/work/agent.ts', additions: 5, deletions: 0 }],
      diffText: '',
      body: BODY,
      labels: ['auto-merge'],
    });
    const comment = renderReviewComment(verdict, { pr: 42, headSha: 'a'.repeat(40), reviewer: 'test' });
    expect(comment).toContain('## Automated review — FAIL');
    expect(comment).toContain('tests_missing');
    expect(comment).toContain('<!-- dirgha-loop-review -->');
  });
});
