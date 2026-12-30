import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanTextForSecrets } from '../../../security/builtin-secret-scanner.js';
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

const GH_PAT = ['ghp_', 'a'.repeat(36)].join('');
const AWS_KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' const keep = 1;',
  `+const token = "${GH_PAT}";`,
  '+const ok = true;',
  ' export { keep };',
  '',
].join('\n');

describe('dirgha pr review --security', () => {
  let directory: string;
  let diffPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-security-'));
    diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('adds built-in secret findings to the artifact and reports the summary in JSON', async () => {
    const mdPath = join(directory, 'review.md');
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags(['--security', `--diff=${diffPath}`, `--md=${mdPath}`, '--json']).flags,
        directory,
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.securityReview).toEqual({
        builtin: { findings: 1, scannedFiles: 1, scannedLines: 2 },
      });
      expect(payload.artifact.findings).toHaveLength(1);
      expect(payload.artifact.findings[0]).toMatchObject({
        file: 'src/a.ts',
        line: 2,
        category: 'security',
        severity: 'high',
        source: 'security',
      });
      expect(JSON.stringify(payload)).not.toContain(GH_PAT);
      expect(payload.artifact.steps[0].patch).toContain(
        `+const token = "${GH_PAT.slice(0, 6)}…${GH_PAT.slice(-3)}";`,
      );
      const md = await readFile(mdPath, 'utf8');
      expect(md).toContain('· source: security');
      expect(md).not.toContain(GH_PAT);
    } finally {
      cap.restore();
    }
  });

  it('prints the security summary to stderr and the Markdown to stdout without --json', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags(['--security', `--diff=${diffPath}`]).flags, directory);
      expect(code).toBe(0);
      expect(cap.stderr).toContain(
        'Security review: 1 finding(s) across 2 added line(s) in 1 file(s)',
      );
      expect(cap.stdout).toContain('### F1 — high / security — `src/a.ts:2`');
      expect(cap.stdout).not.toContain(GH_PAT);
    } finally {
      cap.restore();
    }
  });

  it('redacts secrets on context and deleted lines in the artifact patch', async () => {
    const mixed = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ` const ctx = "${GH_PAT}";`,
      `-const old = "${AWS_KEY}";`,
      '+const clean = true;',
      ' export {};',
      '',
    ].join('\n');
    const mixedPath = join(directory, 'mixed.diff');
    await writeFile(mixedPath, mixed, 'utf8');
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags(['--security', `--diff=${mixedPath}`, '--json']).flags,
        directory,
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.securityReview.builtin.findings).toBe(0);
      const patch = payload.artifact.steps[0].patch as string;
      expect(patch).not.toContain(GH_PAT);
      expect(patch).not.toContain(AWS_KEY);
      expect(scanTextForSecrets(patch)).toEqual([]);
      expect(patch).toContain('const ctx = "ghp_aa…aaa";');
      expect(patch).toContain('const old = "AKIAAB…NOP";');
    } finally {
      cap.restore();
    }
  });

  it('treats --security=true as enabled and rejects --security=false', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags(['--security=true', `--diff=${diffPath}`, '--json']).flags,
        directory,
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.securityReview.builtin.findings).toBe(1);
    } finally {
      cap.restore();
    }
    const bad = captureOutput();
    try {
      const code = await runReview(
        parseFlags(['--security=false', `--diff=${diffPath}`]).flags,
        directory,
      );
      expect(code).toBe(1);
      expect(bad.stderr).toContain('--security is a switch and takes no value.');
    } finally {
      bad.restore();
    }
  });

  it('redacts the patch printed in --step mode when --security is on', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags(['--step', '--security', `--diff=${diffPath}`]).flags,
        directory,
      );
      expect(code).toBe(0);
      expect(cap.stdout).toContain('Step 1/1');
      expect(cap.stdout).not.toContain(GH_PAT);
      expect(cap.stdout).toContain('ghp_aa…aaa');
    } finally {
      cap.restore();
    }
  });

  it('leaves the artifact unchanged without --security', async () => {
    const cap = captureOutput();
    try {
      const code = await runReview(parseFlags([`--diff=${diffPath}`, '--json']).flags, directory);
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.securityReview).toBeUndefined();
      expect(payload.findings).toEqual([]);
    } finally {
      cap.restore();
    }
  });

  it('merges security findings with annotations and model findings', async () => {
    const annotationsPath = join(directory, 'annotations.json');
    await writeFile(
      annotationsPath,
      JSON.stringify([
        {
          file: 'src/a.ts',
          line: 3,
          category: 'tests',
          severity: 'low',
          confidence: 0.6,
          message: 'Add a test.',
        },
      ]),
      'utf8',
    );
    const cap = captureOutput();
    try {
      const code = await runReview(
        parseFlags([
          '--security',
          '--bug-finder=scripted-model',
          `--diff=${diffPath}`,
          `--annotations=${annotationsPath}`,
          '--json',
        ]).flags,
        directory,
        {
          complete: async () =>
            JSON.stringify([
              {
                file: 'src/a.ts',
                line: 3,
                category: 'correctness',
                severity: 'medium',
                confidence: 0.7,
                message: 'Model finding.',
              },
            ]),
        },
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.securityReview.builtin.findings).toBe(1);
      expect(payload.modelReview.findings).toBe(1);
      expect(
        payload.artifact.findings.map((finding: { source?: string }) => finding.source),
      ).toEqual(['security', 'model', undefined]);
    } finally {
      cap.restore();
    }
  });
});
