/**
 * pr/import-findings.ts — import external review findings (SARIF 2.1.0 or a
 * plain JSON finding list) into the review artifact pipeline.
 *
 * Imported findings keep their attribution (`source: 'sarif' | 'json'` plus
 * the tool name) and are filtered to files the diff actually touches, so an
 * external scanner's whole-repository backlog never lands on a PR. The parser
 * is fail-closed: malformed input throws instead of silently importing zero
 * findings.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { FindingCategory, FindingInput, FindingSeverity } from './types.js';

export interface ImportedFindings {
  format: 'sarif' | 'json';
  tool?: string;
  findings: FindingInput[];
  /** External findings dropped because their file is not in the diff or is missing. */
  skipped: number;
}

const SEVERITY_BY_LEVEL: Record<string, FindingSeverity> = {
  error: 'high',
  warning: 'medium',
  note: 'low',
  none: 'info',
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  low: 'low',
  info: 'info',
};
const SEVERITIES: readonly FindingSeverity[] = ['info', 'low', 'medium', 'high', 'critical'];
const CATEGORIES: readonly FindingCategory[] = [
  'correctness',
  'security',
  'performance',
  'style',
  'docs',
  'tests',
  'other',
];

function normalizePath(path: string): string {
  return path
    .replace(/^file:\/\//i, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function severityFromImport(value: unknown): FindingSeverity {
  if (typeof value !== 'string') return 'medium';
  return SEVERITY_BY_LEVEL[value.trim().toLowerCase()] ?? 'medium';
}

function categoryFromRule(ruleId: string | undefined, message: string): FindingCategory {
  const text = `${ruleId ?? ''} ${message}`.toLowerCase();
  if (/(sec|vuln|inject|xss|sqli|crypto|cwe|owasp|secret|auth)/.test(text)) return 'security';
  if (/(perf|complexity|latency)/.test(text)) return 'performance';
  if (/(style|lint|format|naming)/.test(text)) return 'style';
  if (/(doc|comment|readme)/.test(text)) return 'docs';
  if (/(test|spec)/.test(text)) return 'tests';
  if (/(bug|null|undefined|error|except)/.test(text)) return 'correctness';
  return 'other';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Import is not valid JSON.');
  }
}

function positiveLine(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 1 ? (value as number) : 1;
}

interface SarifResult {
  ruleId?: string;
  level?: string;
  message?: { text?: string; markdown?: string };
  properties?: { severity?: string };
  locations?: Array<{ physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number } } }>;
}

/** Parse a SARIF 2.1.0 log; `include` is the set of diff paths. */
export function importSarifFindings(parsed: unknown, include?: ReadonlySet<string>): ImportedFindings {
  const runs = parsed && typeof parsed === 'object' ? (parsed as { runs?: unknown }).runs : undefined;
  if (!Array.isArray(runs)) throw new Error('Import is not a SARIF log (missing runs array).');
  const findings: FindingInput[] = [];
  let skipped = 0;
  let tool: string | undefined;
  for (const run of runs as Array<{ tool?: { driver?: { name?: string } }; results?: SarifResult[] }>) {
    if (!run || typeof run !== 'object') throw new Error('Import is not a SARIF log (run entry is not an object).');
    const driver = run?.tool?.driver?.name;
    if (!tool && typeof driver === 'string') tool = driver;
    const toolName = typeof driver === 'string' ? driver : 'sarif';
    for (const result of run?.results ?? []) {
      const location = result.locations?.[0]?.physicalLocation;
      const rawFile = location?.artifactLocation?.uri;
      const file = typeof rawFile === 'string' ? normalizePath(rawFile) : '';
      if (!file || (include && !include.has(file))) {
        skipped += 1;
        continue;
      }
      const message = result.message?.text ?? result.message?.markdown ?? result.ruleId ?? 'external finding';
      const ruleId = typeof result.ruleId === 'string' ? result.ruleId : undefined;
      findings.push({
        file,
        line: positiveLine(location?.region?.startLine),
        category: categoryFromRule(ruleId, message),
        severity: severityFromImport(result.level ?? result.properties?.severity),
        confidence: 0.7,
        message: ruleId ? `[${toolName} ${ruleId}] ${message}` : `[${toolName}] ${message}`,
        source: 'sarif',
        tool: toolName,
      });
    }
  }
  return { format: 'sarif', ...(tool ? { tool } : {}), findings, skipped };
}

/** Parse a JSON finding list (array, or `{ tool?, findings: [...] }`). */
export function importJsonFindings(parsed: unknown, include?: ReadonlySet<string>): ImportedFindings {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { findings?: unknown }).findings)
      ? ((parsed as { findings: unknown[] }).findings as unknown[])
      : undefined;
  if (!list) throw new Error('Import JSON must be an array of findings or an object with a findings array.');
  const objectTool =
    !Array.isArray(parsed) && typeof (parsed as { tool?: unknown })?.tool === 'string'
      ? ((parsed as { tool: string }).tool as string)
      : undefined;
  const findings: FindingInput[] = [];
  let skipped = 0;
  for (const entry of list) {
    const raw = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : undefined;
    const file = typeof raw?.file === 'string' ? normalizePath(raw.file) : '';
    if (!raw || !file || (include && !include.has(file))) {
      skipped += 1;
      continue;
    }
    const confidence =
      typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1
        ? raw.confidence
        : 0.7;
    findings.push({
      file,
      line: positiveLine(raw.line),
      category: CATEGORIES.includes(raw.category as FindingCategory) ? (raw.category as FindingCategory) : 'other',
      severity: SEVERITIES.includes(raw.severity as FindingSeverity) ? (raw.severity as FindingSeverity) : 'medium',
      confidence,
      message: typeof raw.message === 'string' ? raw.message : '',
      source: 'json',
      tool: typeof raw.tool === 'string' && raw.tool ? raw.tool : objectTool ?? 'json',
    });
  }
  const tool = objectTool ?? findings[0]?.tool;
  return { format: 'json', ...(tool ? { tool } : {}), findings, skipped };
}

/** Pick the importer from the content: SARIF logs have a `runs` array. */
export function importExternalFindings(text: string, include?: ReadonlySet<string>): ImportedFindings {
  const parsed = parseJson(text);
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { runs?: unknown }).runs)) {
    return importSarifFindings(parsed, include);
  }
  return importJsonFindings(parsed, include);
}
