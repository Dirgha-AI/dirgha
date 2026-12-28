import { describe, expect, it } from 'vitest';
import type { ScannerCommandRunner } from '../../modules/arniko/local-scan.js';
import {
  addedLines,
  runExternalSecurityScan,
  runSecurityReview,
  scanDiffForSecrets,
} from '../security-review.js';

const GH_PAT = ['ghp_', 'a'.repeat(36)].join('');
const AWS = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const keep = 1;',
  `-const old = "${AWS}";`,
  `+const token = "${GH_PAT}";`,
  '+const ok = true;',
  ' export { keep };',
  '',
].join('\n');

describe('addedLines', () => {
  it('maps added lines to new-file line numbers and skips context and deleted lines', () => {
    expect(addedLines(DIFF)).toEqual([
      { file: 'src/a.ts', line: 2, text: `const token = "${GH_PAT}";` },
      { file: 'src/a.ts', line: 3, text: 'const ok = true;' },
    ]);
  });

  it('skips deleted and binary files', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      `-const token = "${GH_PAT}";`,
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      '',
    ].join('\n');
    expect(addedLines(diff)).toEqual([]);
  });
});

describe('scanDiffForSecrets', () => {
  it('flags a secret on an added line with its new-file line and redacts the value', () => {
    const result = scanDiffForSecrets(DIFF);
    expect(result.scannedFiles).toBe(1);
    expect(result.scannedLines).toBe(2);
    expect(result.redactions).toEqual([
      { raw: `const token = "${GH_PAT}";`, redacted: `const token = "${GH_PAT.slice(0, 6)}…${GH_PAT.slice(-3)}";` },
    ]);
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding).toMatchObject({
      file: 'src/a.ts',
      line: 2,
      category: 'security',
      severity: 'high',
      confidence: 0.9,
      side: 'new',
      source: 'security',
    });
    expect(finding.message).toContain('builtin-github-pat');
    expect(finding.message).not.toContain(GH_PAT);
  });

  it('does not flag secrets on deleted or context lines', () => {
    const diff = [
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,2 @@',
      ` const context = "${AWS}";`,
      `-const old = "${GH_PAT}";`,
      '+const clean = true;',
      '',
    ].join('\n');
    expect(scanDiffForSecrets(diff).findings).toEqual([]);
  });

  it('returns nothing for a diff with no added lines', () => {
    const diff = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', ''].join('\n');
    expect(scanDiffForSecrets(diff)).toEqual({ findings: [], scannedFiles: 1, scannedLines: 1, redactions: [] });
  });
});

function fakeRunner(overrides: Partial<Record<string, { exitCode: number; stdout: string; stderr: string; notFound?: boolean }>>): ScannerCommandRunner {
  return {
    async run(bin, args) {
      if (args.includes('--version')) return { exitCode: 0, stdout: '1.2.3\n', stderr: '' };
      const canned = overrides[bin];
      if (!canned) return { exitCode: 0, stdout: '', stderr: '', notFound: true };
      return canned;
    },
  };
}

describe('runExternalSecurityScan', () => {
  it('keeps findings on added diff lines and reports skipped and out-of-diff findings', async () => {
    const semgrep = JSON.stringify({
      results: [
        { check_id: 'rule-sqli', path: 'src/a.ts', start: { line: 2 }, extra: { severity: 'ERROR', message: 'SQL injection' } },
        { check_id: 'rule-outside', path: 'src/other.ts', start: { line: 1 }, extra: { severity: 'WARNING', message: 'Outside' } },
        { check_id: 'rule-context', path: 'src/a.ts', start: { line: 1 }, extra: { severity: 'INFO', message: 'Context line' } },
      ],
    });
    const runner = fakeRunner({ semgrep: { exitCode: 0, stdout: semgrep, stderr: '' } });
    const result = await runExternalSecurityScan(DIFF, {
      cwd: '/tmp',
      scanners: ['semgrep', 'gitleaks'],
      runner,
    });
    expect(result.summary).toMatchObject({
      requested: ['semgrep', 'gitleaks'],
      completed: ['semgrep'],
      skipped: ['gitleaks'],
      failed: [],
      findings: 2,
    });
    expect(result.findings).toEqual([
      {
        file: 'src/a.ts',
        line: 2,
        category: 'security',
        severity: 'low',
        confidence: 0.8,
        message: 'Context line [semgrep:rule-context]',
        side: 'new',
        source: 'security',
      },
      {
        file: 'src/a.ts',
        line: 2,
        category: 'security',
        severity: 'high',
        confidence: 0.8,
        message: 'SQL injection [semgrep:rule-sqli]',
        side: 'new',
        source: 'security',
      },
    ]);
    expect(result.summary.warnings.some((line) => line.includes('gitleaks: skipped'))).toBe(true);
    expect(result.summary.warnings).toContain('1 finding(s) outside the diff were skipped');
    expect(result.summary.warnings.some((line) => line.includes('src/other.ts'))).toBe(false);
    expect(result.summary.warnings.some((line) => line.includes('not on an added line; attached to src/a.ts:2'))).toBe(true);
  });

  it('excludes the built-in directory scanner from the external default set', async () => {
    const runner = fakeRunner({});
    const result = await runExternalSecurityScan(DIFF, { cwd: '/tmp', runner });
    expect(result.summary.requested).not.toContain('dirgha-builtin-secrets');
    expect(result.summary.requested.length).toBeGreaterThan(0);
    expect(result.summary.skipped).toEqual(result.summary.requested);
  });

  it('records a scanner error as a warning instead of failing the review', async () => {
    const runner = fakeRunner({ semgrep: { exitCode: 2, stdout: 'not json', stderr: 'boom' } });
    const result = await runExternalSecurityScan(DIFF, { cwd: '/tmp', scanners: ['semgrep'], runner });
    expect(result.findings).toEqual([]);
    expect(result.summary.failed).toEqual(['semgrep']);
    expect(result.summary.warnings.some((line) => line.includes('semgrep: failed'))).toBe(true);
  });
});

describe('runSecurityReview', () => {
  it('runs the built-in scan alone by default', async () => {
    const result = await runSecurityReview({ diffText: DIFF });
    expect(result.builtin).toEqual({ findings: 1, scannedFiles: 1, scannedLines: 2 });
    expect(result.external).toBeUndefined();
    expect(result.findings).toHaveLength(1);
  });

  it('merges built-in and external findings when external options are given', async () => {
    const semgrep = JSON.stringify({
      results: [{ check_id: 'rule-sqli', path: 'src/a.ts', start: { line: 3 }, extra: { severity: 'WARNING', message: 'Weak check' } }],
    });
    const runner = fakeRunner({ semgrep: { exitCode: 0, stdout: semgrep, stderr: '' } });
    const result = await runSecurityReview({
      diffText: DIFF,
      external: { cwd: '/tmp', scanners: ['semgrep'], runner },
    });
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((finding) => finding.source)).toEqual(['security', 'security']);
    expect(result.external).toMatchObject({ completed: ['semgrep'], findings: 1 });
  });
});
