/**
 * pr/security-review.ts — security pass over a pull-request diff.
 *
 * Runs the built-in secret scanner over every added line and maps hits to
 * new-file line numbers. Optionally runs the local external scanners
 * (gitleaks / semgrep / trivy through the Arniko local-scan module) over the
 * working tree and keeps only findings on files and added lines in the diff.
 * Findings join the review artifact with `source: "security"`; matched
 * secrets are redacted by the scanner and never written to the artifact.
 */

import { parseUnifiedDiff } from './diff.js';
import { redactSecretsInText, scanTextForSecrets } from '../security/builtin-secret-scanner.js';
import {
  runArnikoScan,
  type ArnikoFinding,
  type ArnikoScannerName,
  type ScannerCommandRunner,
} from '../modules/arniko/local-scan.js';
import { ARNIKO_SCAN_PROFILES } from '../modules/arniko/scan-profile.js';
import type { FindingInput, FindingSeverity } from './types.js';

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

/** Every added line in the diff with its new-file line number. */
export function addedLines(diffText: string): AddedLine[] {
  const out: AddedLine[] = [];
  for (const file of parseUnifiedDiff(diffText)) {
    if (file.status === 'deleted' || file.status === 'binary') continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'add' && line.newLine !== null) {
          out.push({ file: file.path, line: line.newLine, text: line.text });
        }
      }
    }
  }
  return out;
}

export interface BuiltinSecuritySummary {
  findings: number;
  scannedFiles: number;
  scannedLines: number;
}

export interface ExternalSecuritySummary {
  requested: string[];
  completed: string[];
  skipped: string[];
  failed: string[];
  findings: number;
  warnings: string[];
}

export interface SecurityRedaction {
  raw: string;
  redacted: string;
}

export interface SecurityReviewResult {
  findings: FindingInput[];
  builtin: BuiltinSecuritySummary;
  external?: ExternalSecuritySummary;
  /** Added lines that contained a secret, with the redacted replacement text. */
  redactions: SecurityRedaction[];
}

function builtinSeverity(severity: 'error' | 'warning'): FindingSeverity {
  return severity === 'error' ? 'high' : 'medium';
}

/** Scan every added diff line with the built-in secret scanner. */
export function scanDiffForSecrets(diffText: string): {
  findings: FindingInput[];
  scannedFiles: number;
  scannedLines: number;
  redactions: SecurityRedaction[];
} {
  const lines = addedLines(diffText);
  const findings: FindingInput[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  const redactions: SecurityRedaction[] = [];
  const seenRedactions = new Set<string>();
  for (const entry of lines) {
    files.add(entry.file);
    const hits = scanTextForSecrets(entry.text, entry.file);
    if (hits.length === 0) continue;
    const redacted = redactSecretsInText(entry.text);
    if (redacted !== entry.text && !seenRedactions.has(entry.text)) {
      seenRedactions.add(entry.text);
      redactions.push({ raw: entry.text, redacted });
    }
    for (const hit of hits) {
      const key = `${entry.file}:${entry.line}:${hit.ruleId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        file: entry.file,
        line: entry.line,
        category: 'security',
        severity: builtinSeverity(hit.severity),
        confidence: 0.9,
        message: `${hit.message} [${hit.ruleId}]`,
        side: 'new',
        source: 'security',
      });
    }
  }
  return { findings, scannedFiles: files.size, scannedLines: lines.length, redactions };
}

function externalSeverity(severity: ArnikoFinding['severity']): FindingSeverity {
  if (severity === 'error') return 'high';
  if (severity === 'warning') return 'medium';
  return 'low';
}

function normalizeFindingPath(file: string): string {
  return file.replace(/^\.\//, '').replace(/\\/g, '/');
}

export interface ExternalSecurityOptions {
  cwd: string;
  scanners?: ArnikoScannerName[];
  runner?: ScannerCommandRunner;
}

/** Run the local external scanners and keep findings on added diff lines. */
export async function runExternalSecurityScan(
  diffText: string,
  options: ExternalSecurityOptions,
): Promise<{ findings: FindingInput[]; summary: ExternalSecuritySummary }> {
  const addedByFile = new Map<string, Set<number>>();
  for (const entry of addedLines(diffText)) {
    let set = addedByFile.get(entry.file);
    if (!set) {
      set = new Set();
      addedByFile.set(entry.file, set);
    }
    set.add(entry.line);
  }
  const defaultScanners = ARNIKO_SCAN_PROFILES.local.scanners.filter(
    (name) => name !== 'dirgha-builtin-secrets',
  );
  const report = await runArnikoScan({
    targetDir: options.cwd,
    scanners: options.scanners ?? [...defaultScanners],
    ...(options.runner ? { runner: options.runner } : {}),
  });
  const warnings: string[] = [];
  const findings: FindingInput[] = [];
  const seen = new Set<string>();
  let outsideDiff = 0;
  for (const result of report.results) {
    if (result.status === 'skipped_cli_missing') {
      warnings.push(`${result.scanner}: skipped (${result.detail})`);
      continue;
    }
    if (result.status === 'error') {
      warnings.push(`${result.scanner}: failed (${result.detail})`);
      continue;
    }
    for (const finding of result.findings) {
      if (!finding.file) {
        warnings.push(`${result.scanner}: finding '${finding.ruleId}' has no file and was skipped`);
        continue;
      }
      const file = normalizeFindingPath(finding.file);
      const added = addedByFile.get(file);
      if (!added) {
        outsideDiff += 1;
        continue;
      }
      let line = finding.line;
      if (line === undefined || !added.has(line)) {
        const first = [...added].sort((a, b) => a - b)[0]!;
        warnings.push(
          `${result.scanner}: finding '${finding.ruleId}' in ${file}:${line ?? '?'} is not on an added line; attached to ${file}:${first}`,
        );
        line = first;
      }
      const key = `${file}:${line}:${result.scanner}:${finding.ruleId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        file,
        line,
        category: 'security',
        severity: externalSeverity(finding.severity),
        confidence: 0.8,
        message: `${finding.message} [${result.scanner}:${finding.ruleId}]`,
        side: 'new',
        source: 'security',
      });
    }
  }
  if (outsideDiff > 0) {
    warnings.push(`${outsideDiff} finding(s) outside the diff were skipped`);
  }
  findings.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      (a.message ?? '').localeCompare(b.message ?? ''),
  );
  const summary: ExternalSecuritySummary = {
    requested: [...report.scannersRequested],
    completed: report.results.filter((result) => result.status === 'completed').map((result) => result.scanner),
    skipped: report.results
      .filter((result) => result.status === 'skipped_cli_missing')
      .map((result) => result.scanner),
    failed: report.results.filter((result) => result.status === 'error').map((result) => result.scanner),
    findings: findings.length,
    warnings,
  };
  return { findings, summary };
}

export interface SecurityReviewOptions {
  diffText: string;
  external?: ExternalSecurityOptions;
}

/** Built-in secret scan over added lines, plus optional external scanners. */
export async function runSecurityReview(options: SecurityReviewOptions): Promise<SecurityReviewResult> {
  const builtin = scanDiffForSecrets(options.diffText);
  const result: SecurityReviewResult = {
    findings: builtin.findings,
    builtin: {
      findings: builtin.findings.length,
      scannedFiles: builtin.scannedFiles,
      scannedLines: builtin.scannedLines,
    },
    redactions: builtin.redactions,
  };
  if (options.external) {
    const external = await runExternalSecurityScan(options.diffText, options.external);
    result.findings = [...result.findings, ...external.findings];
    result.external = external.summary;
  }
  return result;
}
