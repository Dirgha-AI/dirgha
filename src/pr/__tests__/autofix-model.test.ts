import { describe, expect, it } from 'vitest';
import type { CommandResult, CommandRunner } from '../../git/runner.js';
import { runAutofixLoop, type PatchApplier } from '../autofix.js';
import {
  createModelFixProposer,
  createModelReReview,
  extractUnifiedDiff,
  parseReReviewVerdict,
  type CompleteFn,
} from '../autofix-model.js';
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

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0 });

describe('extractUnifiedDiff', () => {
  it('returns the diff inside a fenced block and ignores surrounding prose', () => {
    const reply = `Here is the fix.\n\n\`\`\`diff\n${PATCH}\`\`\`\n\nHope that helps.`;
    const extracted = extractUnifiedDiff(reply);
    expect(extracted).toBe(PATCH);
  });

  it('returns a raw diff without a fence', () => {
    const reply = `Sure:\n${PATCH}That is all.`;
    expect(extractUnifiedDiff(reply)).toBe(PATCH);
  });

  it('returns null when the reply has no diff', () => {
    expect(extractUnifiedDiff('I could not find a safe fix.')).toBeNull();
    expect(extractUnifiedDiff('')).toBeNull();
  });

  it('returns null for a fenced block that is not a unified diff', () => {
    const reply = '```diff\n--- a/src/a.ts\n+++ b/src/a.ts\nno hunk header\n```';
    expect(extractUnifiedDiff(reply)).toBeNull();
  });
});

describe('parseReReviewVerdict', () => {
  it('reads the JSON verdict', () => {
    expect(parseReReviewVerdict('{"resolved": true}')).toBe(true);
    expect(parseReReviewVerdict('{"resolved": false}')).toBe(false);
    expect(parseReReviewVerdict('Result: {"resolved":true,"reason":"fixed"}')).toBe(true);
  });

  it('falls back to the words and fails closed on anything else', () => {
    expect(parseReReviewVerdict('UNRESOLVED: the bug is still there')).toBe(false);
    expect(parseReReviewVerdict('RESOLVED')).toBe(true);
    expect(parseReReviewVerdict('I am not sure')).toBeNull();
    expect(parseReReviewVerdict('')).toBeNull();
  });
});

describe('createModelFixProposer', () => {
  it('asks the model with the finding and file content and returns the parsed patch', async () => {
    const prompts: string[] = [];
    const complete: CompleteFn = async (prompt) => {
      prompts.push(prompt);
      return `Fix the constant.\n\n\`\`\`diff\n${PATCH}\`\`\``;
    };
    const proposer = createModelFixProposer({
      complete,
      cwd: '/workspace',
      readFile: async () => 'const x = 2;\nexport { x };\n',
    });
    const artifact = artifactWith(['the constant is off by one']);
    const finding = artifact.findings[0]!;
    const proposal = await proposer(finding, {
      finding,
      attempt: 1,
      maxAttempts: 3,
      artifact,
    });
    expect(proposal).not.toBeNull();
    expect(proposal!.findingId).toBe(finding.id);
    expect(proposal!.patch).toBe(PATCH);
    expect(proposal!.explanation).toBe('Fix the constant.');
    expect(prompts[0]).toContain('the constant is off by one');
    expect(prompts[0]).toContain('const x = 2;');
    expect(prompts[0]).toContain('Attempt 1 of 3');
  });

  it('returns null when the model reply has no diff', async () => {
    const proposer = createModelFixProposer({
      complete: async () => 'I cannot fix this safely.',
      cwd: '/workspace',
      readFile: async () => 'const x = 2;\n',
    });
    const artifact = artifactWith(['broken']);
    const finding = artifact.findings[0]!;
    const proposal = await proposer(finding, { finding, attempt: 1, maxAttempts: 3, artifact });
    expect(proposal).toBeNull();
  });

  it('refuses a finding path that escapes the workspace', async () => {
    const proposer = createModelFixProposer({
      complete: async () => PATCH,
      cwd: '/workspace',
      readFile: async () => 'secret',
    });
    const artifact = artifactWith(['broken']);
    const finding = { ...artifact.findings[0]!, file: '../outside.ts' };
    await expect(
      proposer(finding, { finding, attempt: 1, maxAttempts: 3, artifact }),
    ).rejects.toBeInstanceOf(AutofixError);
  });
});

describe('createModelReReview', () => {
  it('drops a targeted finding only when the model says it is resolved', async () => {
    const artifact = artifactWith(['first issue', 'second issue']);
    const [first, second] = artifact.findings;
    const reReview = createModelReReview({
      complete: async () => '{"resolved": true}',
      cwd: '/workspace',
      readFile: async () => 'const x = 3;\n',
    });
    const updated = await reReview({
      artifact,
      applied: [{ findingId: first!.id, patch: PATCH }],
    });
    expect(updated.findings.map((finding) => finding.id)).toEqual([second!.id]);
    expect(updated.summary.findings).toBe(1);
    expect(updated.summary.bySeverity.high).toBe(1);
    expect(updated.summary.byCategory.correctness).toBe(1);
  });

  it('keeps the finding when the model says unresolved or gives no clear answer', async () => {
    const artifact = artifactWith(['first issue']);
    const finding = artifact.findings[0]!;
    for (const reply of ['{"resolved": false}', 'not sure', '']) {
      const reReview = createModelReReview({
        complete: async () => reply,
        cwd: '/workspace',
        readFile: async () => 'const x = 3;\n',
      });
      const updated = await reReview({ artifact, applied: [{ findingId: finding.id, patch: PATCH }] });
      expect(updated.findings).toHaveLength(1);
    }
  });

  it('does not ask the model about findings that were not targeted', async () => {
    const artifact = artifactWith(['first issue', 'second issue']);
    const [first] = artifact.findings;
    let calls = 0;
    const reReview = createModelReReview({
      complete: async () => {
        calls += 1;
        return '{"resolved": true}';
      },
      cwd: '/workspace',
      readFile: async () => 'const x = 3;\n',
    });
    await reReview({ artifact, applied: [{ findingId: first!.id, patch: PATCH }] });
    expect(calls).toBe(1);
  });
});

describe('model-backed autofix loop', () => {
  it('applies an approved model patch and marks the finding fixed after re-review', async () => {
    const artifact = artifactWith(['the constant is off by one']);
    const gitCalls: string[][] = [];
    const gitRunner: CommandRunner = async (_command, args) => {
      gitCalls.push(args);
      return ok();
    };
    const applyPatch: PatchApplier = async () => ({ applied: true, detail: '' });
    const proposer = createModelFixProposer({
      complete: async () => `\`\`\`diff\n${PATCH}\`\`\``,
      cwd: '/workspace',
      readFile: async () => 'const x = 2;\n',
    });
    const reReview = createModelReReview({
      complete: async () => '{"resolved": true}',
      cwd: '/workspace',
      readFile: async () => 'const x = 3;\n',
    });
    const result = await runAutofixLoop({
      artifact,
      proposer,
      approve: () => true,
      reReview,
      gitRunner,
      cwd: '/workspace',
      applyPatch,
    });
    expect(result.outcomes[0]!.status).toBe('fixed');
    expect(result.appliedCount).toBe(1);
    expect(result.reReviews).toBe(1);
    expect(result.finalArtifact.findings).toHaveLength(0);
    expect(gitCalls).toHaveLength(0);
  });

  it('writes nothing when approval is refused', async () => {
    const artifact = artifactWith(['the constant is off by one']);
    let applied = 0;
    const result = await runAutofixLoop({
      artifact,
      proposer: createModelFixProposer({
        complete: async () => `\`\`\`diff\n${PATCH}\`\`\``,
        cwd: '/workspace',
        readFile: async () => 'const x = 2;\n',
      }),
      approve: () => false,
      reReview: createModelReReview({
        complete: async () => '{"resolved": true}',
        cwd: '/workspace',
        readFile: async () => 'const x = 3;\n',
      }),
      gitRunner: async () => ok(),
      cwd: '/workspace',
      applyPatch: async () => {
        applied += 1;
        return { applied: true, detail: '' };
      },
    });
    expect(result.outcomes[0]!.status).toBe('rejected');
    expect(result.appliedCount).toBe(0);
    expect(applied).toBe(0);
  });
});
