import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandResult, CommandRunner } from '../../git/runner.js';
import {
  applyPatchWithGit,
  formatProposalDiff,
  runAutofixLoop,
  type FixProposal,
  type PatchApplier,
} from '../autofix.js';
import { buildReviewArtifact } from '../review.js';
import { AutofixError, type ReviewArtifact } from '../types.js';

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

function artifactWith(messages: string[]): ReviewArtifact {
  return buildReviewArtifact({
    diffText: DIFF,
    base: 'main',
    head: 'feat/x',
    findings: messages.map((message) => ({
      file: 'src/a.ts',
      line: 1,
      category: 'correctness' as const,
      severity: 'high' as const,
      confidence: 0.8,
      message,
    })),
  });
}

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const x = 2;',
  '+const x = 3;',
  ' export { x };',
  '',
].join('\n');

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0 });

describe('autofix loop', () => {
  it('applies an approved proposal, re-reviews, and records a fixed outcome', async () => {
    const artifact = artifactWith(['fix the constant']);
    const applied: string[] = [];
    const applyPatch: PatchApplier = async (patch) => {
      applied.push(patch);
      return { applied: true, detail: '' };
    };
    let reviews = 0;
    const result = await runAutofixLoop({
      artifact,
      proposer: (finding) => ({ findingId: finding.id, patch: PATCH, explanation: 'bump value' }),
      approve: () => true,
      applyPatch,
      reReview: () => {
        reviews += 1;
        return artifactWith([]);
      },
      gitRunner: async () => {
        throw new Error('git runner must not be called by the fake applier');
      },
      cwd: '/repo',
    });
    expect(applied).toEqual([PATCH]);
    expect(reviews).toBe(1);
    expect(result.appliedCount).toBe(1);
    expect(result.reReviews).toBe(1);
    expect(result.outcomes[0]).toMatchObject({ status: 'fixed', findingId: 'F1' });
    expect(result.outcomes[0]!.attempts[0]!.decision).toBe('resolved');
    expect(result.outcomes[0]!.proposals).toHaveLength(1);
    expect(result.finalArtifact.findings).toHaveLength(0);
  });

  it('never writes when the reviewer rejects a proposal', async () => {
    const artifact = artifactWith(['fix the constant']);
    let applied = false;
    const result = await runAutofixLoop({
      artifact,
      proposer: (finding) => ({ findingId: finding.id, patch: PATCH }),
      approve: () => false,
      applyPatch: async () => {
        applied = true;
        return { applied: true, detail: '' };
      },
      reReview: () => artifact,
      gitRunner: async () => ok(),
      cwd: '/repo',
    });
    expect(applied).toBe(false);
    expect(result.appliedCount).toBe(0);
    expect(result.reReviews).toBe(0);
    expect(result.outcomes[0]).toMatchObject({ status: 'rejected' });
    expect(result.outcomes[0]!.attempts[0]!.decision).toBe('rejected');
    expect(result.outcomes[0]!.proposals).toHaveLength(1);
  });

  it('bounds attempts when the finding survives re-review', async () => {
    const artifact = artifactWith(['persistent issue']);
    let proposals = 0;
    let reviews = 0;
    const result = await runAutofixLoop({
      artifact,
      maxAttempts: 2,
      proposer: (finding) => {
        proposals += 1;
        return { findingId: finding.id, patch: PATCH };
      },
      approve: () => true,
      applyPatch: async () => ({ applied: true, detail: '' }),
      reReview: () => {
        reviews += 1;
        return artifact;
      },
      gitRunner: async () => ok(),
      cwd: '/repo',
    });
    expect(proposals).toBe(2);
    expect(reviews).toBe(2);
    expect(result.maxAttempts).toBe(2);
    expect(result.totalAttempts).toBe(2);
    expect(result.appliedCount).toBe(2);
    expect(result.outcomes[0]).toMatchObject({ status: 'bounded' });
    expect(result.outcomes[0]!.attempts.map((attempt) => attempt.decision)).toEqual([
      'unresolved',
      'unresolved',
    ]);
  });

  it('records no-proposal and apply-failed outcomes without re-review', async () => {
    const artifact = artifactWith(['one', 'two']);
    const result = await runAutofixLoop({
      artifact,
      proposer: (finding) => (finding.id === 'F1' ? null : { findingId: finding.id, patch: PATCH }),
      approve: () => true,
      applyPatch: async () => ({ applied: false, detail: 'patch does not apply' }),
      reReview: () => {
        throw new Error('must not re-review failed applies');
      },
      gitRunner: async () => ok(),
      cwd: '/repo',
    });
    expect(result.outcomes.map((outcome) => outcome.status)).toEqual(['no-proposal', 'failed']);
    expect(result.outcomes[1]!.attempts[0]).toMatchObject({
      decision: 'apply-failed',
      detail: 'patch does not apply',
    });
    expect(result.reReviews).toBe(0);
  });

  it('rejects mismatched finding ids and invalid maxAttempts', async () => {
    const artifact = artifactWith(['one']);
    await expect(
      runAutofixLoop({
        artifact,
        proposer: () => ({ findingId: 'F999', patch: PATCH }),
        approve: () => true,
        applyPatch: async () => ({ applied: true, detail: '' }),
        reReview: () => artifact,
        gitRunner: async () => ok(),
        cwd: '/repo',
      }),
    ).rejects.toBeInstanceOf(AutofixError);
    await expect(
      runAutofixLoop({
        artifact,
        maxAttempts: 0,
        proposer: () => null,
        approve: () => true,
        applyPatch: async () => ({ applied: true, detail: '' }),
        reReview: () => artifact,
        gitRunner: async () => ok(),
        cwd: '/repo',
      }),
    ).rejects.toThrow(/positive integer/);
  });

  it('default git applier only runs git apply and never pushes or commits', async () => {
    const calls: string[][] = [];
    const gitRunner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return ok();
    };
    const tmp = await mkdtemp(join(tmpdir(), 'dirgha-autofix-'));
    try {
      const artifact = artifactWith(['fix the constant']);
      const result = await runAutofixLoop({
        artifact,
        proposer: (finding) => ({ findingId: finding.id, patch: PATCH }),
        approve: () => true,
        applyPatch: applyPatchWithGit,
        reReview: () => artifactWith([]),
        gitRunner,
        cwd: '/repo',
        tmpDir: tmp,
      });
      expect(result.outcomes[0]!.status).toBe('fixed');
      expect(calls).toHaveLength(2);
      expect(calls[0]![0]).toBe('git');
      expect(calls[0]!.slice(1, 3)).toEqual(['apply', '--check']);
      expect(calls[1]![1]).toBe('apply');
      expect(calls[1]!.includes('--check')).toBe(false);
      for (const call of calls) {
        const joined = call.join(' ');
        expect(joined).not.toMatch(/\b(push|commit|remote)\b/);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('shows proposals as diffs', () => {
    const text = formatProposalDiff({
      findingId: 'F1',
      patch: PATCH,
      explanation: 'bump value',
    });
    expect(text).toContain('Finding F1: proposed patch');
    expect(text).toContain('bump value');
    expect(text).toContain('@@ -1,2 +1,2 @@');
  });
});
