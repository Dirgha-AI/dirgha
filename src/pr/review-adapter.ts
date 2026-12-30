/**
 * pr/review-adapter.ts — model-backed review adapter for `dirgha pr review`.
 *
 * The adapter turns a diff (plus optional work-item context and review
 * criteria) into the same deterministic `ReviewArtifact` the annotation path
 * produces. The model client is injectable; the default client speaks the
 * OpenAI-compatible `/chat/completions` wire so OpenAI, DeepSeek, OpenRouter,
 * Ollama and llama.cpp all work with one code path. No key is stored here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseUnifiedDiff } from './diff.js';
import { buildReviewArtifact } from './review.js';
import {
  FINDING_CATEGORIES,
  FINDING_SEVERITIES,
} from './review.js';
import type { FindingInput, ReviewArtifact } from './types.js';
import type { WorkItem } from '../work/types.js';

export class ReviewAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewAdapterError';
  }
}

export interface ReviewModelClient {
  complete(input: { system: string; user: string }): Promise<string>;
}

export interface OpenAiCompatibleClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  fetchImpl?: typeof fetch;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export function createOpenAiCompatibleClient(options: OpenAiCompatibleClientOptions): ReviewModelClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ReviewAdapterError('A fetch implementation is required.');
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  return {
    async complete({ system, user }): Promise<string> {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000);
      try {
        const response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: options.model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature: options.temperature ?? 0,
            max_tokens: options.maxTokens ?? 4000,
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          throw new ReviewAdapterError(`Review model HTTP ${response.status}: ${text.slice(0, 300)}`);
        }
        let parsed: { choices?: Array<{ message?: { content?: string } }> };
        try {
          parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
        } catch {
          throw new ReviewAdapterError(`Review model returned non-JSON: ${text.slice(0, 200)}`);
        }
        const content = parsed.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new ReviewAdapterError('Review model returned no message content.');
        return content;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

export interface ReviewClientFromEnv {
  client: ReviewModelClient;
  model: string;
  provider: string;
}

/** Build a client from DIRGHA_REVIEW_* / OPENAI_* env vars; null when unconfigured. */
export function reviewClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { model?: string; fetchImpl?: typeof fetch } = {},
): ReviewClientFromEnv | null {
  const model = overrides.model ?? env.DIRGHA_REVIEW_MODEL ?? env.OPENAI_MODEL;
  const apiKey = env.DIRGHA_REVIEW_API_KEY ?? env.OPENAI_API_KEY;
  const baseUrl = env.DIRGHA_REVIEW_BASE_URL ?? env.OPENAI_BASE_URL ?? (apiKey ? 'https://api.openai.com/v1' : undefined);
  if (!model || !baseUrl) return null;
  const maxTokens = env.DIRGHA_REVIEW_MAX_TOKENS ? Number(env.DIRGHA_REVIEW_MAX_TOKENS) : undefined;
  const temperature = env.DIRGHA_REVIEW_TEMPERATURE ? Number(env.DIRGHA_REVIEW_TEMPERATURE) : undefined;
  return {
    client: createOpenAiCompatibleClient({
      baseUrl,
      apiKey,
      model,
      fetchImpl: overrides.fetchImpl,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : undefined,
      temperature: Number.isFinite(temperature) ? temperature : undefined,
    }),
    model,
    provider: env.DIRGHA_REVIEW_PROVIDER ?? 'openai-compatible',
  };
}

export interface ReviewPromptInput {
  diffText: string;
  workItem?: Pick<WorkItem, 'id' | 'title' | 'description' | 'acceptance' | 'labels'>;
  criteria?: string;
  maxFindings?: number;
  /** Cap the diff characters sent to the model (default 80,000). */
  maxDiffChars?: number;
}

export function buildReviewPrompt(input: ReviewPromptInput): { system: string; user: string } {
  const maxFindings = input.maxFindings ?? 20;
  const maxDiffChars = input.maxDiffChars ?? 80_000;
  const system = [
    'You are a precise code reviewer. Review the unified diff and return ONLY a JSON array of findings.',
    'Each finding is an object: {"file": string, "line": number, "category": string, "severity": string, "confidence": number, "message": string, "side": "new"|"old"}.',
    `category must be one of: ${FINDING_CATEGORIES.join(', ')}.`,
    `severity must be one of: ${FINDING_SEVERITIES.join(', ')}.`,
    'confidence is a number in [0, 1]. file must be a path that appears in the diff. line is a positive integer in the new file (or the old file when side is "old").',
    `Report at most ${maxFindings} findings, highest severity first. Report only defects you can justify from the diff and the provided context; no praise, no summary, no style nits unless they are real defects.`,
    'If nothing is wrong, return [].',
  ].join('\n');

  const sections: string[] = [];
  if (input.workItem) {
    sections.push(
      [
        '## Work item',
        `- id: ${input.workItem.id}`,
        `- title: ${input.workItem.title}`,
        input.workItem.acceptance.length > 0
          ? `- acceptance criteria:\n${input.workItem.acceptance.map((entry) => `  - ${entry}`).join('\n')}`
          : '',
        '',
        input.workItem.description.trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  if (input.criteria && input.criteria.trim() !== '') {
    sections.push(`## Review criteria\n${input.criteria.trim()}`);
  }
  const diff =
    input.diffText.length > maxDiffChars
      ? `${input.diffText.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} characters]`
      : input.diffText;
  sections.push(`## Diff\n\`\`\`diff\n${diff}\n\`\`\``);
  return { system, user: sections.join('\n\n') };
}

function extractJsonArray(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const start = candidate.indexOf('[');
    const end = candidate.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as unknown;
      } catch {
        // fall through
      }
    }
    throw new ReviewAdapterError('Review model did not return a JSON array of findings.');
  }
}

/** Parse and validate model output against the diff; fails closed on bad findings. */
export function parseReviewFindings(text: string, diffText: string): FindingInput[] {
  const parsed = extractJsonArray(text);
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { findings?: unknown }).findings)
      ? ((parsed as { findings: unknown[] }).findings)
      : null;
  if (!rawList) throw new ReviewAdapterError('Review model output must be a JSON array (or {findings: [...]}).');
  const findings: FindingInput[] = [];
  for (let index = 0; index < rawList.length; index += 1) {
    const entry = rawList[index];
    if (!entry || typeof entry !== 'object') {
      throw new ReviewAdapterError(`Finding ${index} is not an object.`);
    }
    const record = entry as Record<string, unknown>;
    const finding: FindingInput = {
      file: String(record.file ?? ''),
      line: Number(record.line),
      category: record.category as FindingInput['category'],
      severity: record.severity as FindingInput['severity'],
      confidence: Number(record.confidence),
      ...(typeof record.message === 'string' ? { message: record.message } : {}),
      ...(record.side === 'new' || record.side === 'old' ? { side: record.side } : {}),
    };
    findings.push(finding);
  }
  // Validate against the diff: file membership, integer line, category,
  // severity and confidence via the artifact builder, then hunk membership so
  // a hallucinated line outside every hunk cannot enter a signed artifact.
  try {
    buildReviewArtifact({ diffText, base: 'base', head: 'head', findings });
  } catch (error) {
    throw new ReviewAdapterError(
      `Review model returned an invalid finding: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const files = parseUnifiedDiff(diffText);
  for (const finding of findings) {
    const side = finding.side ?? 'new';
    const fileEntry = files.find(
      (entry) => entry.path === finding.file || entry.newPath === finding.file || entry.oldPath === finding.file,
    );
    const inHunk = fileEntry?.hunks.some((hunk) =>
      hunk.lines.some((line) => (side === 'new' ? line.newLine === finding.line : line.oldLine === finding.line)),
    );
    if (!inHunk) {
      throw new ReviewAdapterError(
        `Review model returned a finding at ${finding.file}:${finding.line}, which is not inside any diff hunk.`,
      );
    }
  }
  return findings;
}

export interface RunModelReviewInput {
  diffText: string;
  base: string;
  head: string;
  workItem?: ReviewPromptInput['workItem'];
  criteria?: string;
  client: ReviewModelClient;
  reviewer: string;
  model: string;
  provider?: string;
  maxFindings?: number;
}

export interface RunModelReviewResult {
  artifact: ReviewArtifact;
  findings: FindingInput[];
  prompt: { system: string; user: string };
  reviewer: { kind: 'model'; name: string; model: string; provider?: string };
}

export async function runModelReview(input: RunModelReviewInput): Promise<RunModelReviewResult> {
  const prompt = buildReviewPrompt({
    diffText: input.diffText,
    workItem: input.workItem,
    criteria: input.criteria,
    maxFindings: input.maxFindings,
  });
  const text = await input.client.complete(prompt);
  const findings = parseReviewFindings(text, input.diffText);
  const artifact = buildReviewArtifact({
    diffText: input.diffText,
    base: input.base,
    head: input.head,
    findings,
  });
  return {
    artifact,
    findings,
    prompt,
    reviewer: {
      kind: 'model',
      name: input.reviewer,
      model: input.model,
      ...(input.provider ? { provider: input.provider } : {}),
    },
  };
}

/** Load review criteria from an explicit path or REVIEW.md / .dirgha/review.md. */
export async function loadReviewCriteria(cwd: string, explicitPath?: string): Promise<string | undefined> {
  const candidates = explicitPath
    ? [explicitPath]
    : [join(cwd, 'REVIEW.md'), join(cwd, '.dirgha', 'review.md')];
  for (const path of candidates) {
    try {
      const text = await readFile(path, 'utf8');
      if (text.trim() !== '') return text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !explicitPath) continue;
      if (explicitPath) {
        throw new ReviewAdapterError(
          `Could not read review criteria '${path}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return undefined;
}
