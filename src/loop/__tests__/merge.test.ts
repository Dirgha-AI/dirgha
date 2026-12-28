import { describe, expect, it } from 'vitest';
import {
  commitStatusArgs,
  evaluateAutoMerge,
  fetchPrState,
  mergeCommandArgs,
  parsePrState,
  type GhRunner,
} from '../merge.js';
import type { PrState } from '../types.js';

function state(overrides: Partial<PrState> = {}): PrState {
  return {
    number: 7,
    headSha: 'a'.repeat(40),
    labels: ['auto-merge', 'risk:low'],
    isDraft: false,
    mergeable: 'MERGEABLE',
    checks: [
      { name: 'lint', status: 'completed', conclusion: 'success' },
      { name: 'typecheck', status: 'completed', conclusion: 'success' },
      { name: 'unit', status: 'completed', conclusion: 'success' },
      { name: 'drift', status: 'completed', conclusion: 'success' },
      { name: 'secret-scan', status: 'completed', conclusion: 'success' },
      { name: 'review-guard', status: 'completed', conclusion: 'success' },
    ],
    author: 'author-bot',
    reviewStatus: { context: 'river-review', state: 'success', creator: 'reviewer-bot' },
    ...overrides,
  };
}

describe('loop auto-merge decision', () => {
  it('allows a labelled PR with green checks and river-review success', () => {
    const decision = evaluateAutoMerge(state());
    expect(decision.eligible).toBe(true);
    expect(decision.reasons).toEqual([]);
  });

  it('refuses founder-gate, needs-human, missing checks and missing review', () => {
    expect(evaluateAutoMerge(state({ labels: ['auto-merge', 'founder-gate'] })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ labels: ['auto-merge', 'needs-human'] })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ labels: ['risk:low'] })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ isDraft: true })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ mergeable: 'CONFLICTING' })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ reviewStatus: null })).eligible).toBe(false);
    expect(evaluateAutoMerge(state({ reviewStatus: { context: 'river-review', state: 'failure' } })).eligible).toBe(false);
    const pending = state();
    pending.checks = pending.checks.map((check) => (check.name === 'unit' ? { ...check, conclusion: null, status: 'in_progress' } : check));
    const decision = evaluateAutoMerge(pending);
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.join(' ')).toContain('unit');
    expect(evaluateAutoMerge(state(), { guardOk: false }).eligible).toBe(false);
    // The review:approved label is not a review signal: it is not bound to the head.
    expect(evaluateAutoMerge(state({ labels: ['auto-merge', 'review:approved'], reviewStatus: null })).eligible).toBe(false);
    // A status the author set on its own pull request is not an independent review.
    expect(
      evaluateAutoMerge(state({ reviewStatus: { context: 'river-review', state: 'success', creator: 'author-bot' } })).eligible,
    ).toBe(false);
  });

  it('parses gh pr view JSON including the river-review status context', () => {
    const parsed = parsePrState({
      number: 9,
      url: 'https://github.com/Dirgha-AI/dirgha/pull/9',
      headRefOid: 'b'.repeat(40),
      labels: [{ name: 'auto-merge' }, { name: 'risk:low' }],
      isDraft: false,
      mergeable: 'MERGEABLE',
      author: { login: 'author-bot' },
      statusCheckRollup: [
        { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { context: 'river-review', state: 'SUCCESS', creator: { login: 'reviewer-bot' } },
      ],
    });
    expect(parsed.labels).toEqual(['auto-merge', 'risk:low']);
    expect(parsed.checks[0]).toMatchObject({ name: 'lint', status: 'completed', conclusion: 'success' });
    expect(parsed.author).toBe('author-bot');
    expect(parsed.reviewStatus).toEqual({ context: 'river-review', state: 'success', creator: 'reviewer-bot' });
  });

  it('reads the river-review creator from the REST statuses API, not the rollup', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'pr') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            number: 9,
            url: 'https://github.com/Dirgha-AI/dirgha/pull/9',
            headRefOid: 'b'.repeat(40),
            labels: [{ name: 'auto-merge' }],
            isDraft: false,
            mergeable: 'MERGEABLE',
            author: { login: 'author-bot' },
            // The real gh rollup carries no creator on a StatusContext.
            statusCheckRollup: [
              { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { context: 'river-review', state: 'SUCCESS' },
            ],
          }),
        };
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          statuses: [
            {
              context: 'river-review',
              state: 'success',
              creator: { login: 'reviewer-bot' },
              updated_at: '2026-12-28T12:00:00Z',
            },
          ],
        }),
      };
    };
    const state = await fetchPrState(gh, '/repo', 9);
    expect(state.reviewStatus).toEqual({ context: 'river-review', state: 'success', creator: 'reviewer-bot' });
    expect(state.author).toBe('author-bot');
    expect(calls.some((args) => args[0] === 'api' && args[1] === `repos/Dirgha-AI/dirgha/commits/${'b'.repeat(40)}/status`)).toBe(true);
  });

  it('builds merge and commit-status argv', () => {
    expect(mergeCommandArgs({ pr: 5, sha: 'c'.repeat(40) })).toEqual([
      'pr',
      'merge',
      '5',
      '--squash',
      '--delete-branch',
      '--match-head-commit',
      'c'.repeat(40),
    ]);
    expect(mergeCommandArgs({ pr: 5, auto: true })).toEqual(['pr', 'merge', '5', '--auto', '--squash', '--delete-branch']);
    const status = commitStatusArgs({
      repo: 'Dirgha-AI/dirgha',
      sha: 'd'.repeat(40),
      state: 'success',
      description: 'review passed',
    });
    expect(status.slice(0, 2)).toEqual(['api', `repos/Dirgha-AI/dirgha/statuses/${'d'.repeat(40)}`]);
    expect(status).toContain('state=success');
    expect(status).toContain('context=river-review');
  });
});
