/**
 * pr/review.ts — guided diff review: hunk walker, annotation validation and
 * deterministic JSON/Markdown review artifacts.
 *
 * The artifact contains no wall-clock fields; findings are sorted and the
 * diff is hashed so identical inputs always render identical output.
 */

import { createHash } from 'node:crypto';
import { assertOk, type CommandRunner } from '../git/runner.js';
import { diffFileStats, parseUnifiedDiff, type DiffFile, type DiffHunk } from './diff.js';
import {
  ReviewAnnotationError,
  type FindingCategory,
  type FindingInput,
  type FindingSeverity,
  type FindingSource,
  type ReviewArtifact,
  type ReviewFinding,
  type ReviewStep,
} from './types.js';
import { countTriage, FINDING_TRIAGE_STATES } from './triage.js';

export const FINDING_CATEGORIES: readonly FindingCategory[] = [
  'correctness',
  'security',
  'performance',
  'style',
  'docs',
  'tests',
  'other',
];

export const FINDING_SEVERITIES: readonly FindingSeverity[] = [
  'info',
  'low',
  'medium',
  'high',
  'critical',
];

export const FINDING_SOURCES: readonly FindingSource[] = ['annotation', 'model', 'security', 'sarif', 'json'];

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export interface ReviewHunkStep {
  index: number;
  total: number;
  file: string;
  hunk: DiffHunk;
  patch: string;
}

/** Walk the diff hunk by hunk in deterministic order. */
export async function walkReviewDiff(
  diffText: string,
  visit: (step: ReviewHunkStep) => void | Promise<void>,
): Promise<void> {
  const files = parseUnifiedDiff(diffText);
  const hunks: Array<{ file: string; hunk: DiffHunk }> = [];
  for (const file of files) {
    for (const hunk of file.hunks) hunks.push({ file: file.path, hunk });
  }
  for (let i = 0; i < hunks.length; i += 1) {
    const entry = hunks[i]!;
    await visit({
      index: i + 1,
      total: hunks.length,
      file: entry.file,
      hunk: entry.hunk,
      patch: entry.hunk.patch,
    });
  }
}

function validateFinding(input: FindingInput, files: DiffFile[]): FindingInput {
  if (!input || typeof input !== 'object') {
    throw new ReviewAnnotationError('Finding must be an object.');
  }
  if (typeof input.file !== 'string' || input.file.trim() === '') {
    throw new ReviewAnnotationError('Finding requires a non-empty file.');
  }
  const file = input.file.trim();
  const known = files.some(
    (entry) => entry.path === file || entry.oldPath === file || entry.newPath === file,
  );
  if (!known) {
    throw new ReviewAnnotationError(`Finding references file '${file}' which is not in the diff.`);
  }
  if (!Number.isInteger(input.line) || input.line < 1) {
    throw new ReviewAnnotationError(`Finding on '${file}' requires a positive integer line.`);
  }
  if (!FINDING_CATEGORIES.includes(input.category)) {
    throw new ReviewAnnotationError(
      `Finding on '${file}:${input.line}' has invalid category '${String(input.category)}'.`,
    );
  }
  if (!FINDING_SEVERITIES.includes(input.severity)) {
    throw new ReviewAnnotationError(
      `Finding on '${file}:${input.line}' has invalid severity '${String(input.severity)}'.`,
    );
  }
  if (
    typeof input.confidence !== 'number' ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 1
  ) {
    throw new ReviewAnnotationError(
      `Finding on '${file}:${input.line}' requires confidence in [0, 1].`,
    );
  }
  if (input.side !== undefined && input.side !== 'new' && input.side !== 'old') {
    throw new ReviewAnnotationError(`Finding on '${file}:${input.line}' has invalid side.`);
  }
  if (input.source !== undefined && !FINDING_SOURCES.includes(input.source)) {
    throw new ReviewAnnotationError(
      `Finding on '${file}:${input.line}' has invalid source '${String(input.source)}'.`,
    );
  }
  if (input.triage !== undefined && !FINDING_TRIAGE_STATES.includes(input.triage)) {
    throw new ReviewAnnotationError(
      `Finding on '${file}:${input.line}' has invalid triage '${String(input.triage)}'.`,
    );
  }
  return {
    ...input,
    file,
    message: typeof input.message === 'string' ? input.message : '',
  };
}

function findHunk(file: DiffFile, line: number, side: 'new' | 'old'): number | undefined {
  for (const hunk of file.hunks) {
    const hit = hunk.lines.some((entry) =>
      side === 'new'
        ? entry.newLine === line
        : entry.oldLine === line,
    );
    if (hit) return hunk.index;
  }
  return undefined;
}

function canonicalFindings(
  inputs: FindingInput[],
  files: DiffFile[],
): ReviewFinding[] {
  const validated = inputs.map((input) => validateFinding(input, files));
  validated.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    const sev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sev !== 0) return sev;
    if (a.category !== b.category) return a.category.localeCompare(b.category);
    if (a.confidence !== b.confidence) return b.confidence - a.confidence;
    return (a.message ?? '').localeCompare(b.message ?? '');
  });
  return validated.map((input, index) => {
    const side = input.side ?? 'new';
    const fileEntry = files.find(
      (entry) => entry.path === input.file || entry.newPath === input.file || entry.oldPath === input.file,
    );
    const hunk = fileEntry ? findHunk(fileEntry, input.line, side) : undefined;
    return {
      id: `F${index + 1}`,
      file: input.file,
      line: input.line,
      category: input.category,
      severity: input.severity,
      confidence: input.confidence,
      message: input.message ?? '',
      side,
      hunk,
      ...(input.source ? { source: input.source } : {}),
      ...(input.tool ? { tool: input.tool } : {}),
      ...(input.triage && input.triage !== 'open' ? { triage: input.triage } : {}),
    };
  });
}

function buildSteps(files: DiffFile[]): ReviewStep[] {
  const steps: ReviewStep[] = [];
  for (const file of files) {
    for (const hunk of file.hunks) {
      steps.push({
        index: steps.length + 1,
        file: file.path,
        ...(file.oldPath !== file.newPath ? { oldFile: file.oldPath } : {}),
        hunk: hunk.index,
        header: hunk.header,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        additions: hunk.lines.filter((line) => line.kind === 'add').length,
        deletions: hunk.lines.filter((line) => line.kind === 'del').length,
        patch: hunk.patch,
      });
    }
  }
  return steps;
}

export interface BuildReviewArtifactOptions {
  diffText: string;
  base: string;
  head: string;
  baseSha?: string;
  headSha?: string;
  findings?: FindingInput[];
}

/** Build a deterministic review artifact from a diff and annotations. */
export function buildReviewArtifact(options: BuildReviewArtifactOptions): ReviewArtifact {
  const files = parseUnifiedDiff(options.diffText);
  const findings = canonicalFindings(options.findings ?? [], files);
  const steps = buildSteps(files);
  const bySeverity = Object.fromEntries(
    FINDING_SEVERITIES.map((severity) => [severity, 0]),
  ) as Record<FindingSeverity, number>;
  const byCategory = Object.fromEntries(
    FINDING_CATEGORIES.map((category) => [category, 0]),
  ) as Record<FindingCategory, number>;
  for (const finding of findings) {
    bySeverity[finding.severity] += 1;
    byCategory[finding.category] += 1;
  }
  const byTriage = countTriage(findings);
  return {
    version: 1,
    base: options.base,
    head: options.head,
    ...(options.baseSha ? { baseSha: options.baseSha } : {}),
    ...(options.headSha ? { headSha: options.headSha } : {}),
    diffSha256: createHash('sha256').update(options.diffText).digest('hex'),
    files: files.map((file) => ({ path: file.path, ...diffFileStats(file) })),
    steps,
    findings,
    summary: {
      files: files.length,
      hunks: steps.length,
      findings: findings.length,
      bySeverity,
      byCategory,
      byTriage,
    },
  };
}

/** Render the artifact as stable Markdown (no timestamps or random ids). */
export function renderReviewMarkdown(artifact: ReviewArtifact): string {
  const lines: string[] = [];
  lines.push(`# Review: \`${artifact.base}\`...\`${artifact.head}\``);
  lines.push('');
  lines.push(
    `Diff \`${artifact.diffSha256.slice(0, 12)}\` · ${artifact.summary.files} file(s) · ${artifact.summary.hunks} hunk(s) · ${artifact.summary.findings} finding(s)`,
  );
  lines.push('');
  lines.push('## Findings');
  lines.push('');
  if (artifact.findings.length === 0) {
    lines.push('No findings recorded.');
  } else {
    for (const finding of artifact.findings) {
      lines.push(
        `### ${finding.id} — ${finding.severity} / ${finding.category} — \`${finding.file}:${finding.line}\``,
      );
      lines.push('');
      if (finding.message) {
        lines.push(finding.message);
        lines.push('');
      }
      const hunk = finding.hunk !== undefined ? ` · hunk ${finding.hunk}` : '';
      const source = finding.source ? ` · source: ${finding.source}${finding.tool ? ` (${finding.tool})` : ''}` : '';
      const triage = finding.triage && finding.triage !== 'open' ? ` · triage: ${finding.triage}` : '';
      lines.push(`Confidence: ${finding.confidence.toFixed(2)}${hunk}${source}${triage}`);
      lines.push('');
    }
  }
  if (artifact.steps.length > 0) {
    lines.push('## Steps');
    lines.push('');
    for (const step of artifact.steps) {
      lines.push(
        `${step.index}. \`${step.file}\` hunk ${step.hunk} — ${step.header} (+${step.additions}/-${step.deletions})`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export interface CollectReviewDiffOptions {
  gitRunner: CommandRunner;
  cwd: string;
  base: string;
  head?: string;
}

/** Resolve both endpoints before collecting the three-dot PR diff, without colors. */
export async function collectReviewDiff(options: CollectReviewDiffOptions): Promise<{
  base: string;
  head: string;
  /** Immutable commits resolved before collecting the diff, for provenance. */
  baseSha: string;
  headSha: string;
  diffText: string;
}> {
  const { gitRunner, cwd, base } = options;
  const head =
    options.head ??
    assertOk(await gitRunner('git', ['branch', '--show-current'], { cwd }), 'git branch --show-current')
      .stdout.trim();
  if (!head) {
    throw new ReviewAnnotationError('Cannot review a detached HEAD; pass --head=<branch>.');
  }
  const resolveCommit = async (ref: string, role: 'base' | 'head'): Promise<string> => {
    const sha = assertOk(
      await gitRunner('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd }),
      `git rev-parse ${ref}^{commit}`,
    ).stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      throw new ReviewAnnotationError(`Could not resolve review ${role} '${ref}' to a full commit SHA.`);
    }
    return sha;
  };
  const headSha = await resolveCommit(head, 'head');
  const baseSha = await resolveCommit(base, 'base');
  const result = assertOk(
    await gitRunner(
      'git',
      ['diff', '--no-color', '--unified=3', '--end-of-options', `${baseSha}...${headSha}`],
      { cwd },
    ),
    `git diff ${baseSha}...${headSha}`,
  );
  return { base, head, baseSha, headSha, diffText: result.stdout };
}
