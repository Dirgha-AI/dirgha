/**
 * loop/review.ts — deterministic diff review for the auto-merge rail plus an
 * optional model review through the existing OpenAI-compatible adapter.
 *
 * The deterministic rules are the hard gate: (a) every changed path stays
 * inside the declared ticket scope, (b) logic changes add or update a test,
 * (c) zero founder-gate paths, (d) blast radius within limits. The model
 * review adds findings on top and fails closed when it errors.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { reviewClientFromEnv, runModelReview } from '../pr/review-adapter.js';
import type { FindingInput } from '../pr/types.js';
import { classifyChanges, matchesAnyGlob, parseScopeFromText, scopeFromLabels } from './scope.js';
import {
  DEFAULT_BLAST_RADIUS,
  DEFAULT_LABELS,
  type ChangedFile,
  type LoopScope,
  type ReviewFinding,
  type ReviewVerdict,
} from './types.js';

export interface ModelReviewSummary {
  ran: boolean;
  findings: number;
  high: number;
  error?: string;
  model?: string;
}

export interface ReviewInput {
  files: ChangedFile[];
  diffText: string;
  body?: string;
  labels?: string[];
  ticketScope?: LoopScope;
  modelFindings?: FindingInput[];
  modelReview?: ModelReviewSummary;
  maxFiles?: number;
  maxLoc?: number;
}

export function reviewPullRequest(input: ReviewInput): ReviewVerdict {
  const labels = (input.labels ?? []).map((label) => label.toLowerCase());
  const classification = classifyChanges(input.files, {
    diffText: input.diffText,
    maxFiles: input.maxFiles ?? DEFAULT_BLAST_RADIUS.maxFiles,
    maxLoc: input.maxLoc ?? DEFAULT_BLAST_RADIUS.maxLoc,
  });
  const declared = input.ticketScope?.paths?.length
    ? input.ticketScope.paths
    : [...new Set([...parseScopeFromText(input.body), ...scopeFromLabels(labels)])];
  const scopeDeclared = declared.length > 0;
  const outOfScope = scopeDeclared
    ? classification.changedPaths.filter((path) => !matchesAnyGlob(path, declared))
    : [];

  const findings: ReviewFinding[] = [];
  if (!scopeDeclared) {
    findings.push({
      severity: 'medium',
      rule: 'scope_missing',
      message: 'No declared scope: add a "## Scope" section with path globs or scope:<glob> labels.',
    });
  }
  for (const path of outOfScope) {
    findings.push({
      severity: 'high',
      rule: 'scope_violation',
      message: `Changed path is outside the declared scope: ${path}`,
      file: path,
    });
  }
  if (classification.testsRequired) {
    findings.push({
      severity: 'high',
      rule: 'tests_missing',
      message: 'Logic files changed but no test file was added or updated.',
    });
  }
  if (classification.founderGate) {
    for (const reason of classification.founderGateReasons) {
      findings.push({ severity: 'high', rule: 'founder_gate', message: reason });
    }
  }
  const modelFindings = input.modelFindings ?? [];
  for (const finding of modelFindings) {
    if (finding.severity !== 'high' && finding.severity !== 'critical') continue;
    findings.push({
      severity: 'high',
      rule: 'model_review',
      message: `${finding.file}:${finding.line} ${finding.message ?? 'model review finding'}`,
      file: finding.file,
    });
  }
  if (input.modelReview?.ran && input.modelReview.error) {
    findings.push({
      severity: 'high',
      rule: 'model_review_error',
      message: `Model review failed closed: ${input.modelReview.error}`,
    });
  }

  const high = findings.filter((finding) => finding.severity === 'high' || finding.severity === 'critical');
  const ok = high.length === 0;
  const autoMergeEligible =
    ok && scopeDeclared && !classification.founderGate && labels.includes(DEFAULT_LABELS.autoMerge);
  const summary = ok
    ? `review passed: ${classification.changedPaths.length} file(s), risk ${classification.risk}, ${findings.length} finding(s)`
    : `review failed: ${high.length} high finding(s) — ${high.map((finding) => finding.rule).join(', ')}`;

  return {
    ok,
    autoMergeEligible,
    findings,
    classification,
    scopeDeclared,
    outOfScope,
    missingTests: classification.testsRequired,
    ...(input.modelReview ? { modelReview: input.modelReview } : {}),
    summary,
  };
}

export interface ReviewCommentMeta {
  pr?: number;
  headSha?: string;
  reviewer?: string;
  model?: string;
}

export function renderReviewComment(verdict: ReviewVerdict, meta: ReviewCommentMeta = {}): string {
  const lines: string[] = [];
  lines.push(`## Automated review — ${verdict.ok ? 'PASS' : 'FAIL'}`);
  lines.push('');
  if (meta.pr !== undefined) lines.push(`- PR: #${meta.pr}`);
  if (meta.headSha) lines.push(`- Head: \`${meta.headSha}\``);
  if (meta.reviewer) lines.push(`- Reviewer: ${meta.reviewer}${meta.model ? ` (${meta.model})` : ''}`);
  lines.push(`- Risk tier: \`${verdict.classification.risk}\``);
  lines.push(`- Changed files: ${verdict.classification.changedPaths.length} (blast radius ${verdict.classification.blastRadius.files} files / ${verdict.classification.blastRadius.loc} LOC)`);
  lines.push(`- Declared scope: ${verdict.scopeDeclared ? 'yes' : 'no'}`);
  lines.push(`- Auto-merge eligible: ${verdict.autoMergeEligible ? 'yes' : 'no'}`);
  lines.push('');
  if (verdict.findings.length === 0) {
    lines.push('No findings.');
  } else {
    lines.push('| Severity | Rule | Detail |');
    lines.push('|---|---|---|');
    for (const finding of verdict.findings) {
      lines.push(`| ${finding.severity} | ${finding.rule} | ${finding.message.replace(/\|/g, '\\|')} |`);
    }
  }
  if (verdict.modelReview) {
    lines.push('');
    lines.push(
      `Model review: ${verdict.modelReview.ran ? `${verdict.modelReview.findings} finding(s), ${verdict.modelReview.high} high` : 'not configured'}${verdict.modelReview.error ? ` — error: ${verdict.modelReview.error}` : ''}`,
    );
  }
  lines.push('');
  lines.push('<!-- dirgha-loop-review -->');
  return `${lines.join('\n')}\n`;
}

export interface ModelReviewOptions {
  base?: string;
  head?: string;
  env?: NodeJS.ProcessEnv;
  reviewer?: string;
  model?: string;
  maxFindings?: number;
}

/** Run the model review only when DIRGHA_REVIEW_* / OPENAI_* is configured. */
export async function runModelReviewIfConfigured(
  diffText: string,
  options: ModelReviewOptions = {},
): Promise<{ summary: ModelReviewSummary; findings: FindingInput[] }> {
  const env = options.env ?? process.env;
  const configured = reviewClientFromEnv(env, options.model ? { model: options.model } : {});
  if (!configured) {
    return { summary: { ran: false, findings: 0, high: 0 }, findings: [] };
  }
  try {
    const result = await runModelReview({
      diffText,
      base: options.base ?? 'main',
      head: options.head ?? 'HEAD',
      client: configured.client,
      reviewer: options.reviewer ?? 'dirgha-loop-review',
      model: configured.model,
      provider: configured.provider,
      ...(options.maxFindings !== undefined ? { maxFindings: options.maxFindings } : {}),
    });
    const high = result.findings.filter(
      (finding) => finding.severity === 'high' || finding.severity === 'critical',
    ).length;
    return {
      summary: { ran: true, findings: result.findings.length, high, model: configured.model },
      findings: result.findings,
    };
  } catch (error) {
    return {
      summary: {
        ran: true,
        findings: 0,
        high: 0,
        model: configured.model,
        error: error instanceof Error ? error.message : String(error),
      },
      findings: [],
    };
  }
}
