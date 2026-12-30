/**
 * pr/model-review.ts — model-backed bug finder for a diff.
 *
 * Sends the diff to a model through an injected `CompleteFn` and turns the
 * reply into validated `FindingInput` entries. Nothing is applied or posted:
 * findings join the deterministic review artifact with `source: "model"` and
 * go through the same validation as hand-written annotations.
 *
 * The model is asked for a JSON array. Fenced or bare JSON is accepted; an
 * item that references a file not in the diff, a non-positive line, or an
 * unknown category/severity is dropped with a reason instead of being
 * silently coerced. A missing confidence defaults to 0.5 and an out-of-range
 * one is clamped to [0, 1].
 */

import { parseUnifiedDiff, type DiffFile } from './diff.js';
import { FINDING_CATEGORIES, FINDING_SEVERITIES } from './review.js';
import type { CompleteFn } from './autofix-model.js';
import type { FindingCategory, FindingInput, FindingSeverity } from './types.js';

export type { CompleteFn };

export const DEFAULT_MODEL_REVIEW_MAX_FINDINGS = 20;
export const DEFAULT_MODEL_REVIEW_MAX_DIFF_CHARS = 60_000;
export const DEFAULT_MODEL_REVIEW_MAX_TOKENS = 2048;

export interface ModelReviewDropped {
  index?: number;
  reason: string;
}

export interface ModelReviewPrompt {
  system: string;
  prompt: string;
  truncated: boolean;
}

export interface ParseModelFindingsResult {
  findings: FindingInput[];
  dropped: ModelReviewDropped[];
}

export interface ModelReviewResult extends ParseModelFindingsResult {
  raw: string;
  truncated: boolean;
}

export interface RunModelReviewOptions {
  diffText: string;
  complete: CompleteFn;
  maxFindings?: number;
  maxDiffChars?: number;
  maxTokens?: number;
}

const SYSTEM_PROMPT = [
  'You are a precise code reviewer.',
  'Report only defects you can point to in the diff: correctness bugs, security issues, data loss, crashes, broken contracts, and missing tests for changed behaviour.',
  'Do not report style nits or speculative concerns.',
  'Reply with a JSON array only, no prose.',
  'Each item must be an object:',
  '{"file": "path exactly as it appears in the diff", "line": <new-file line number, positive integer>, "category": "correctness|security|performance|style|docs|tests|other", "severity": "info|low|medium|high|critical", "confidence": <number between 0 and 1>, "message": "one sentence describing the defect"}',
  'If there are no defects, reply with [].',
].join(' ');

/** Build the system + user prompt for a diff, truncating very large diffs. */
export function buildModelReviewPrompt(
  diffText: string,
  opts: { maxDiffChars?: number; maxFindings?: number } = {},
): ModelReviewPrompt {
  const limit = Math.max(1_000, opts.maxDiffChars ?? DEFAULT_MODEL_REVIEW_MAX_DIFF_CHARS);
  const maxFindings = Math.max(1, opts.maxFindings ?? DEFAULT_MODEL_REVIEW_MAX_FINDINGS);
  const truncated = diffText.length > limit;
  const shown = truncated
    ? `${diffText.slice(0, limit)}\n[... diff truncated at ${limit} characters ...]`
    : diffText;
  const longestBackticks = Math.max(0, ...(shown.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestBackticks + 1));
  const prompt = [
    'Review this diff for defects.',
    '',
    `${fence}diff`,
    shown,
    fence,
    '',
    truncated
      ? `The diff was truncated to ${limit} characters; only report findings in the shown portion.`
      : '',
    `Return at most ${maxFindings} findings as a JSON array.`,
  ]
    .filter((line) => line !== '')
    .join('\n');
  return { system: SYSTEM_PROMPT, prompt, truncated };
}

function extractJsonArray(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty reply');
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    /* try fenced or embedded JSON */
  }
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const body = match[1]?.trim();
    if (!body) continue;
    try {
      return JSON.parse(body) as unknown;
    } catch {
      /* try the next fenced block */
    }
  }
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    } catch {
      /* fall through */
    }
  }
  throw new Error('reply did not contain a JSON array');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Validate a model reply against the diff's files. Never throws. */
export function parseModelFindings(
  text: string,
  files: DiffFile[],
  opts: { maxFindings?: number } = {},
): ParseModelFindingsResult {
  const maxFindings = Math.max(1, opts.maxFindings ?? DEFAULT_MODEL_REVIEW_MAX_FINDINGS);
  const dropped: ModelReviewDropped[] = [];
  let parsed: unknown;
  try {
    parsed = extractJsonArray(text);
  } catch (error) {
    return {
      findings: [],
      dropped: [{ reason: error instanceof Error ? error.message : String(error) }],
    };
  }
  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else {
    const record = asRecord(parsed);
    if (record && Array.isArray(record.findings)) {
      items = record.findings;
    } else {
      return { findings: [], dropped: [{ reason: 'model reply was not a JSON array of findings' }] };
    }
  }

  const findings: FindingInput[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    if (findings.length >= maxFindings) {
      dropped.push({ index, reason: `over the ${maxFindings}-finding limit` });
      continue;
    }
    const item = asRecord(items[index]);
    if (!item) {
      dropped.push({ index, reason: 'finding is not an object' });
      continue;
    }
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (!file) {
      dropped.push({ index, reason: 'finding requires a file' });
      continue;
    }
    const fileEntry = files.find(
      (entry) => entry.path === file || entry.newPath === file || entry.oldPath === file,
    );
    if (!fileEntry) {
      dropped.push({ index, reason: `file '${file}' is not in the diff` });
      continue;
    }
    const line = typeof item.line === 'number' ? item.line : Number.NaN;
    if (!Number.isInteger(line) || line < 1) {
      dropped.push({ index, reason: `finding on '${file}' requires a positive integer line` });
      continue;
    }
    if (item.side !== undefined && item.side !== 'new' && item.side !== 'old') {
      dropped.push({ index, reason: `invalid side '${String(item.side)}'` });
      continue;
    }
    const side = item.side === 'old' ? 'old' : 'new';
    const inDiff = fileEntry.hunks.some((hunk) =>
      hunk.lines.some((entry) => (side === 'new' ? entry.newLine === line : entry.oldLine === line)),
    );
    if (!inDiff) {
      dropped.push({ index, reason: `line ${line} is not in the diff for '${file}'` });
      continue;
    }
    const category = typeof item.category === 'string' ? item.category.trim().toLowerCase() : '';
    if (!(FINDING_CATEGORIES as readonly string[]).includes(category)) {
      dropped.push({ index, reason: `invalid category '${String(item.category)}'` });
      continue;
    }
    const severity = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : '';
    if (!(FINDING_SEVERITIES as readonly string[]).includes(severity)) {
      dropped.push({ index, reason: `invalid severity '${String(item.severity)}'` });
      continue;
    }
    let confidence = 0.5;
    if (typeof item.confidence === 'number' && Number.isFinite(item.confidence)) {
      confidence = Math.min(1, Math.max(0, item.confidence));
    }
    const message = typeof item.message === 'string' ? item.message.trim() : '';
    const key = `${file}\u0000${line}\u0000${category}\u0000${severity}\u0000${message}`;
    if (seen.has(key)) {
      dropped.push({ index, reason: 'duplicate finding' });
      continue;
    }
    seen.add(key);
    findings.push({
      file,
      line,
      category: category as FindingCategory,
      severity: severity as FindingSeverity,
      confidence,
      message,
      side,
      source: 'model',
    });
  }
  return { findings, dropped };
}

/** Ask the model for findings on a diff and validate its reply. */
export async function runModelReview(options: RunModelReviewOptions): Promise<ModelReviewResult> {
  const built = buildModelReviewPrompt(options.diffText, {
    ...(options.maxDiffChars !== undefined ? { maxDiffChars: options.maxDiffChars } : {}),
    ...(options.maxFindings !== undefined ? { maxFindings: options.maxFindings } : {}),
  });
  const raw = await options.complete(built.prompt, {
    system: built.system,
    maxTokens: options.maxTokens ?? DEFAULT_MODEL_REVIEW_MAX_TOKENS,
  });
  const files = parseUnifiedDiff(options.diffText);
  const parsed = parseModelFindings(raw, files, {
    ...(options.maxFindings !== undefined ? { maxFindings: options.maxFindings } : {}),
  });
  return { ...parsed, raw, truncated: built.truncated };
}
