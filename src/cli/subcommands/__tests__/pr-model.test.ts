import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompleteFn } from '../../../pr/index.js';
import { parseFlags } from '../../flags.js';
import { runReview } from '../pr.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' const x = 1;',
  '-const y = 2;',
  '+const y = 3;',
  '+if (x === y) { throw new Error("boom"); }',
  ' export { x, y };',
  '',
].join('\n');

describe('dirgha pr review --bug-finder', () => {
  let directory: string;
  let diffPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-model-'));
    diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('adds model findings to the artifact and reports the model summary in JSON', async () => {
    const calls: Array<{ prompt: string; system?: string }> = [];
    const complete: CompleteFn = async (prompt, options) => {
      calls.push({ prompt, system: options?.system });
      return JSON.stringify([
        {
          file: 'src/a.ts',
          line: 4,
          category: 'correctness',
          severity: 'high',
          confidence: 0.85,
          message: 'Condition is always true after the change.',
        },
        {
          file: 'src/elsewhere.ts',
          line: 1,
          category: 'correctness',
          severity: 'low',
          confidence: 0.5,
          message: 'Not in the diff.',
        },
      ]);
    };
    const mdPath = join(directory, 'review.md');
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, `--md=${mdPath}`, '--json']).flags, directory,
        { complete },
      );
      expect(code).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.system).toContain('JSON array only');
      expect(calls[0]!.prompt).toContain('+if (x === y)');
      const payload = JSON.parse(cap.stdout);
      expect(payload.modelReview).toEqual({
        model: 'scripted-model',
        findings: 1,
        dropped: [{ index: 1, reason: "file 'src/elsewhere.ts' is not in the diff" }],
        truncated: false,
      });
      expect(payload.artifact.findings).toHaveLength(1);
      expect(payload.artifact.findings[0]).toMatchObject({
        file: 'src/a.ts',
        line: 4,
        category: 'correctness',
        severity: 'high',
        source: 'model',
      });
      const md = await readFile(mdPath, 'utf8');
      expect(md).toContain('· source: model');
    } finally {
      cap.restore();
    }
  });

  it('merges model findings with hand-written annotations and keeps their sources', async () => {
    const annotationsPath = join(directory, 'annotations.json');
    await writeFile(
      annotationsPath,
      JSON.stringify([
        {
          file: 'src/a.ts',
          line: 2,
          category: 'tests',
          severity: 'low',
          confidence: 0.6,
          message: 'Add a regression test.',
        },
      ]),
      'utf8',
    );
    const complete: CompleteFn = async () =>
      JSON.stringify([
        {
          file: 'src/a.ts',
          line: 4,
          category: 'correctness',
          severity: 'medium',
          confidence: 0.7,
          message: 'Model finding.',
        },
      ]);
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, `--annotations=${annotationsPath}`, '--json']).flags, directory,
        { complete },
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.artifact.findings.map((finding: { source?: string }) => finding.source)).toEqual([
        undefined,
        'model',
      ]);
    } finally {
      cap.restore();
    }
  });

  it('prints the prompt on --dry-run without calling the model', async () => {
    const complete: CompleteFn = async () => {
      throw new Error('should not be called');
    };
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, '--dry-run', '--max-findings=3']).flags, directory,
        { complete },
      );
      expect(code).toBe(0);
      expect(cap.stdout).toContain('Dry run: model review prompt for scripted-model (nothing was sent).');
      expect(cap.stdout).toContain('Return at most 3 findings as a JSON array.');
      expect(cap.stdout).toContain('+if (x === y)');
    } finally {
      cap.restore();
    }

    const jsonCap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, '--dry-run', '--json']).flags, directory,
        { complete },
      );
      expect(code).toBe(0);
      const payload = JSON.parse(jsonCap.stdout);
      expect(payload).toMatchObject({ dryRun: true, model: 'scripted-model', truncated: false });
      expect(payload.prompt).toContain('```diff');
    } finally {
      jsonCap.restore();
    }
  });

  it('rejects a bare --bug-finder or --max-findings flag', async () => {
    const bareModel = captureOutput();
    try {
      const code = await runReview(parseFlags([`--diff=${diffPath}`, '--bug-finder']).flags, directory, {
        complete: async () => '[]',
      });
      expect(code).toBe(1);
      expect(bareModel.stderr).toContain('--bug-finder requires a value');
    } finally {
      bareModel.restore();
    }
    const emptyModel = captureOutput();
    try {
      const code = await runReview(parseFlags([`--diff=${diffPath}`, '--bug-finder=']).flags, directory, {
        complete: async () => '[]',
      });
      expect(code).toBe(1);
      expect(emptyModel.stderr).toContain('--bug-finder requires a non-empty value');
    } finally {
      emptyModel.restore();
    }
    const bareMax = captureOutput();
    try {
      const code = await runReview(
        parseFlags([`--diff=${diffPath}`, '--bug-finder=scripted-model', '--max-findings']).flags,
        directory,
        { complete: async () => '[]' },
      );
      expect(code).toBe(1);
      expect(bareMax.stderr).toContain('--max-findings requires a value');
    } finally {
      bareMax.restore();
    }
  });

  it('keeps --post --dry-run output when combined with --bug-finder --dry-run', async () => {
    const complete: CompleteFn = async () => {
      throw new Error('should not be called');
    };
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags([`--diff=${diffPath}`, '--bug-finder=scripted-model', '--dry-run', '--post']).flags,
        directory,
        { complete },
      );
      expect(code).toBe(0);
      expect(cap.stderr).toContain('Dry run: model review prompt for scripted-model');
      expect(cap.stderr).toContain('Dry run: would run gh pr comment <pr> --body-file <body.md>');
      expect(cap.stdout).toContain('# Review');
    } finally {
      cap.restore();
    }
  });

  it('rejects an invalid --max-findings value', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, '--max-findings=0']).flags, directory,
        { complete: async () => '[]' },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('--max-findings must be a positive integer.');
    } finally {
      cap.restore();
    }
  });

  it('fails closed when the model call throws', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--bug-finder=scripted-model', `--diff=${diffPath}`, '--json']).flags, directory, {
        complete: async () => {
          throw new Error('provider unavailable');
        },
      });
      expect(code).toBe(1);
      expect(cap.stderr).toContain('provider unavailable');
    } finally {
      cap.restore();
    }
  });
});
