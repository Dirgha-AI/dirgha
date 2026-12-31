/* Offline merge-train fixtures; contain no real credentials or forge data. */
import { createHash } from 'node:crypto';
import type { MergeGateInput } from '../../merge/gate.js';
import type { ReviewArtifact } from '../types.js';
import type { MergeTrainPr } from '../merge-train.js';

export const TRAIN_DIFF = [
  'diff --git a/CHANGELOG.md b/CHANGELOG.md',
  '--- a/CHANGELOG.md',
  '+++ b/CHANGELOG.md',
  '@@ -1 +1,2 @@',
  ' # Changelog',
  '+Merge train plan.',
  '',
].join('\n');

export function trainReviewArtifact(head: string): ReviewArtifact {
  return {
    version: 1,
    base: 'main',
    head,
    diffSha256: createHash('sha256').update(TRAIN_DIFF).digest('hex'),
    files: [{ path: 'CHANGELOG.md', hunks: 1, additions: 1, deletions: 0 }],
    steps: [],
    findings: [],
    summary: {
      files: 1,
      hunks: 1,
      findings: 0,
      bySeverity: { info: 0, low: 0, medium: 0, high: 0, critical: 0 },
      byCategory: { correctness: 0, security: 0, performance: 0, style: 0, docs: 0, tests: 0, other: 0 },
    },
  };
}

export function trainGate(number: number, overrides: Partial<MergeGateInput> = {}): MergeGateInput {
  const headSha = number.toString(16).padStart(40, '0');
  return {
    repo: 'example/offline-fixture',
    pr: number,
    title: `Offline fixture #${number}`,
    author: 'author',
    base: 'main',
    headSha,
    mergeable: 'MERGEABLE',
    isDraft: false,
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    reviews: [{ author: 'approver', state: 'APPROVED', commitId: headSha }],
    files: [{ path: 'CHANGELOG.md', additions: 1, deletions: 0 }],
    diffText: TRAIN_DIFF,
    reviewArtifact: trainReviewArtifact(`feat/${number}`),
    independentReviewer: { name: 'independent-reviewer' },
    riskTier: 'medium',
    policyDecision: { verdict: 'allow' },
    ...overrides,
  };
}

export function trainPr(
  number: number,
  options: { stackedOn?: number; gate?: Partial<MergeGateInput> } = {},
): MergeTrainPr {
  return {
    number,
    ...(options.stackedOn === undefined ? {} : { stackedOn: options.stackedOn }),
    gate: trainGate(number, options.gate),
  };
}
