/**
 * pr/autofix-model.ts — model-backed fix proposer and re-review for the
 * bounded autofix loop.
 *
 * The model call is injected (`complete`), so the prompt, the diff parsing
 * and the re-review verdict are deterministic and testable without a
 * provider. A proposal is returned only when the reply contains a parseable
 * unified diff; anything else is `null` (no proposal), never a guessed patch.
 * A re-review that cannot be parsed keeps the finding (fail closed).
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { FixContext, FixProposal, FixProposer, ReReviewFn } from './autofix.js';
import { FINDING_CATEGORIES, FINDING_SEVERITIES } from './review.js';
import {
  AutofixError,
  type FindingCategory,
  type FindingSeverity,
  type ReviewArtifact,
  type ReviewFinding,
} from './types.js';

export interface CompleteOptions {
  system?: string;
  maxTokens?: number;
}

/** One-shot text completion. The CLI wires this to the provider registry. */
export type CompleteFn = (prompt: string, options?: CompleteOptions) => Promise<string>;

export interface ModelAutofixOptions {
  complete: CompleteFn;
  cwd: string;
  /** Max characters of the target file included in the prompt (default 24 000). */
  maxFileChars?: number;
  readFile?: (path: string) => Promise<string>;
}

const DEFAULT_MAX_FILE_CHARS = 24_000;

const FIX_SYSTEM_PROMPT = [
  'You are a precise code-fix proposer.',
  'Reply with a single unified diff that applies with `git apply` to the file shown.',
  'Use the exact file path from the finding in the ---/+++ headers and include @@ hunk headers.',
  'Change only what the finding requires. Do not include commentary inside the diff block.',
].join(' ');

const REREVIEW_SYSTEM_PROMPT = [
  'You verify whether a code review finding is resolved in the current file content.',
  'Reply with JSON only: {"resolved": true} or {"resolved": false}.',
  'If the problem described by the finding is still present, or you cannot tell, answer false.',
].join(' ');

function resolveInsideWorkspace(cwd: string, file: string): string {
  const root = resolve(cwd);
  const target = isAbsolute(file) ? resolve(file) : resolve(root, file);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AutofixError(`Finding path '${file}' escapes the workspace '${cwd}'.`);
  }
  return target;
}

async function readTarget(
  options: ModelAutofixOptions,
  file: string,
): Promise<string> {
  const read = options.readFile ?? ((path: string) => readFile(path, 'utf8'));
  const target = resolveInsideWorkspace(options.cwd, file);
  let content: string;
  try {
    content = await read(target);
  } catch {
    return '';
  }
  const limit = options.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  if (content.length > limit) {
    return `${content.slice(0, limit)}\n… (truncated at ${limit} characters)`;
  }
  return content;
}

function buildFixPrompt(finding: ReviewFinding, fileContent: string, context: FixContext): string {
  const lines = [
    `Finding ${finding.id} (${finding.severity} / ${finding.category}) at ${finding.file}:${finding.line}`,
    finding.message ? `Problem: ${finding.message}` : 'Problem: (no message recorded)',
    `Attempt ${context.attempt} of ${context.maxAttempts}.`,
    '',
    `Current content of ${finding.file}:`,
    '```',
    fileContent || '(file not available)',
    '```',
    '',
    'Return one unified diff in a ```diff block that fixes this finding.',
  ];
  return lines.join('\n');
}

function buildReReviewPrompt(finding: ReviewFinding, fileContent: string): string {
  const lines = [
    `Finding ${finding.id} (${finding.severity} / ${finding.category}) at ${finding.file}:${finding.line}`,
    finding.message ? `Problem: ${finding.message}` : 'Problem: (no message recorded)',
    '',
    `Current content of ${finding.file}:`,
    '```',
    fileContent || '(file not available)',
    '```',
    '',
    'Is this finding resolved? Reply with JSON only: {"resolved": true} or {"resolved": false}.',
  ];
  return lines.join('\n');
}

function isDiffBodyLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('@@') ||
    line.startsWith('+') ||
    line.startsWith('-') ||
    line.startsWith(' ') ||
    line.startsWith('\\') ||
    line.trim() === ''
  );
}

function looksLikeUnifiedDiff(text: string): boolean {
  return (
    /^--- .+$/m.test(text) &&
    /^\+\+\+ .+$/m.test(text) &&
    /^@@ .+ @@/m.test(text)
  );
}

/**
 * Extract the first unified diff from a model reply. Fenced ```diff blocks
 * win; otherwise the reply is scanned from the first `diff --git` / `--- `
 * line and cut at the first line that cannot belong to a diff.
 */
export function extractUnifiedDiff(reply: string): string | null {
  if (typeof reply !== 'string' || reply.trim() === '') return null;
  const fence = /```(?:diff|patch)?[ \t]*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(reply)) !== null) {
    const body = match[1] ?? '';
    if (looksLikeUnifiedDiff(body)) return `${body.trimEnd()}\n`;
  }
  const lines = reply.split(/\r?\n/);
  const start = lines.findIndex(
    (line) => line.startsWith('diff --git ') || line.startsWith('--- '),
  );
  if (start === -1) return null;
  const collected: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (index > start && !isDiffBodyLine(line)) break;
    collected.push(line);
  }
  const candidate = `${collected.join('\n').trimEnd()}\n`;
  return looksLikeUnifiedDiff(candidate) ? candidate : null;
}

function firstProseLine(reply: string): string | undefined {
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('```') || line.startsWith('diff --git ') || line.startsWith('--- ')) break;
    return line.slice(0, 200);
  }
  return undefined;
}

/** Parse the re-review verdict; null when the reply is not a clear answer. */
export function parseReReviewVerdict(reply: string): boolean | null {
  if (typeof reply !== 'string' || reply.trim() === '') return null;
  const json = /\{[\s\S]*?"resolved"\s*:\s*(true|false)[\s\S]*?\}/i.exec(reply);
  if (json) return json[1]!.toLowerCase() === 'true';
  if (/\bUNRESOLVED\b/i.test(reply)) return false;
  if (/\bRESOLVED\b/i.test(reply)) return true;
  return null;
}

/** Build a FixProposer that asks the model for a unified diff per finding. */
export function createModelFixProposer(options: ModelAutofixOptions): FixProposer {
  return async (finding: ReviewFinding, context: FixContext): Promise<FixProposal | null> => {
    const content = await readTarget(options, finding.file);
    const reply = await options.complete(buildFixPrompt(finding, content, context), {
      system: FIX_SYSTEM_PROMPT,
      maxTokens: 4096,
    });
    const patch = extractUnifiedDiff(reply);
    if (!patch) return null;
    const explanation = firstProseLine(reply);
    return explanation
      ? { findingId: finding.id, patch, explanation }
      : { findingId: finding.id, patch };
  };
}

function recount(artifact: ReviewArtifact, findings: ReviewFinding[]): ReviewArtifact {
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
  return {
    ...artifact,
    findings,
    summary: { ...artifact.summary, findings: findings.length, bySeverity, byCategory },
  };
}

/**
 * Build a ReReviewFn that asks the model whether each targeted finding is
 * resolved in the updated file. A finding is dropped only on an explicit
 * `{"resolved": true}`; an unparseable reply keeps it.
 */
export function createModelReReview(options: ModelAutofixOptions): ReReviewFn {
  return async ({ artifact, applied }) => {
    const targeted = new Set(applied.map((proposal) => proposal.findingId));
    const remaining: ReviewFinding[] = [];
    for (const finding of artifact.findings) {
      if (!targeted.has(finding.id)) {
        remaining.push(finding);
        continue;
      }
      const content = await readTarget(options, finding.file);
      const reply = await options.complete(buildReReviewPrompt(finding, content), {
        system: REREVIEW_SYSTEM_PROMPT,
        maxTokens: 64,
      });
      const resolved = parseReReviewVerdict(reply);
      if (resolved === true) continue;
      remaining.push(finding);
    }
    return recount(artifact, remaining);
  };
}
