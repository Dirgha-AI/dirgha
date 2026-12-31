import { describe, expect, it } from 'vitest';
import {
  importExternalFindings,
  importJsonFindings,
  importSarifFindings,
  severityFromImport,
} from '../import-findings.js';
import { buildReviewArtifact } from '../review.js';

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

const SARIF = JSON.stringify({
  version: '2.1.0',
  runs: [
    {
      tool: { driver: { name: 'semgrep' } },
      results: [
        {
          ruleId: 'javascript.express.security.audit.xss',
          level: 'error',
          message: { text: 'Unsanitized user input reaches innerHTML' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }],
        },
        {
          ruleId: 'style.no-trailing-space',
          level: 'warning',
          message: { text: 'Trailing whitespace' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'src/other.ts' }, region: { startLine: 4 } } }],
        },
        {
          ruleId: 'no-location',
          level: 'note',
          message: { text: 'No location' },
        },
      ],
    },
  ],
});

describe('external finding import', () => {
  it('maps SARIF levels to severities', () => {
    expect(severityFromImport('error')).toBe('high');
    expect(severityFromImport('WARNING')).toBe('medium');
    expect(severityFromImport('note')).toBe('low');
    expect(severityFromImport('none')).toBe('info');
    expect(severityFromImport('bogus')).toBe('medium');
    expect(severityFromImport(undefined)).toBe('medium');
  });

  it('prefers the SARIF level over properties.severity and falls back to properties when level is absent', () => {
    const imported = importSarifFindings(
      {
        runs: [
          {
            tool: { driver: { name: 'tool' } },
            results: [
              {
                ruleId: 'r1',
                level: 'error',
                properties: { severity: 'low' },
                message: { text: 'x' },
                locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }],
              },
              {
                ruleId: 'r2',
                properties: { severity: 'critical' },
                message: { text: 'y' },
                locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 2 } } }],
              },
            ],
          },
        ],
      },
      new Set(['src/a.ts']),
    );
    expect(imported.findings.map((finding) => finding.severity)).toEqual(['high', 'critical']);
  });

  it('imports SARIF findings with tool attribution and filters to the diff', () => {
    const imported = importSarifFindings(JSON.parse(SARIF), new Set(['src/a.ts']));
    expect(imported.format).toBe('sarif');
    expect(imported.tool).toBe('semgrep');
    expect(imported.skipped).toBe(2);
    expect(imported.findings).toEqual([
      {
        file: 'src/a.ts',
        line: 1,
        category: 'security',
        severity: 'high',
        confidence: 0.7,
        message: '[semgrep javascript.express.security.audit.xss] Unsanitized user input reaches innerHTML',
        source: 'sarif',
        tool: 'semgrep',
      },
    ]);
  });

  it('imports a JSON finding list with defaults and normalizes paths', () => {
    const imported = importJsonFindings(
      {
        tool: 'lint-tool',
        findings: [
          { file: './src/a.ts', line: 2, severity: 'critical', category: 'correctness', message: 'boom' },
          { file: 'src/a.ts', line: 1, severity: 'nope', category: 'nope' },
          { file: 'src/untouched.ts', line: 1 },
          { line: 1 },
        ],
      },
      new Set(['src/a.ts']),
    );
    expect(imported.format).toBe('json');
    expect(imported.tool).toBe('lint-tool');
    expect(imported.skipped).toBe(2);
    expect(imported.findings[0]).toMatchObject({
      file: 'src/a.ts',
      line: 2,
      severity: 'critical',
      category: 'correctness',
      confidence: 0.7,
      source: 'json',
      tool: 'lint-tool',
    });
    expect(imported.findings[1]).toMatchObject({ severity: 'medium', category: 'other', message: '' });
  });

  it('picks the importer from the content and fails closed on bad input', () => {
    expect(importExternalFindings(SARIF).format).toBe('sarif');
    expect(importExternalFindings(JSON.stringify([{ file: 'src/a.ts', line: 1 }])).format).toBe('json');
    expect(() => importExternalFindings('not json')).toThrow(/not valid JSON/);
    expect(() => importExternalFindings('{"hello": 1}')).toThrow(/findings array/);
    expect(() => importSarifFindings({ runs: 'nope' })).toThrow(/missing runs array/);
    expect(() => importSarifFindings({ runs: ['garbage', 42] })).toThrow(/run entry is not an object/);
  });

  it('merges imported findings into a review artifact with attribution', () => {
    const imported = importExternalFindings(SARIF, new Set(['src/a.ts']));
    const artifact = buildReviewArtifact({
      diffText: DIFF,
      base: 'main',
      head: 'feat/x',
      findings: imported.findings,
    });
    expect(artifact.findings).toHaveLength(1);
    expect(artifact.findings[0]).toMatchObject({ source: 'sarif', tool: 'semgrep', severity: 'high' });
    expect(artifact.summary.bySeverity.high).toBe(1);
  });
});
