/**
 * merge/auto-approve.ts — deterministic auto-approval rules with observe mode.
 *
 * The rules decide whether a pull request would qualify for automatic
 * approval without a human approval: low risk, no open high/critical
 * findings, green checks and a small diff. In observe mode the caller records
 * the outcome in the signed merge-decision receipt and leaves the gate verdict
 * unchanged, so teams can watch the rule's decisions before trusting them.
 *
 * Pure: every input is plain data, so tests need no network or clock.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { PrRiskScore } from '../pr/risk.js';
import type { ReviewFinding } from '../pr/types.js';
import { isBlockingFinding } from '../pr/triage.js';
import type { PrCheck } from './gate.js';

export interface AutoApprovalRuleResult {
  id: string;
  pass: boolean;
  detail: string;
}

export interface AutoApprovalEvaluation {
  wouldAutoApprove: boolean;
  rules: AutoApprovalRuleResult[];
}

export const AUTO_APPROVAL_LIMITS = {
  maxFiles: 10,
  maxChangedLines: 400,
} as const;

export interface AutoApprovalInput {
  risk: PrRiskScore;
  findings: readonly ReviewFinding[];
  checks: readonly PrCheck[];
  files: readonly { path: string; additions?: number; deletions?: number }[];
  /** False when the caller has no review artifact bound to the diff. */
  hasReviewArtifact: boolean;
}

export function evaluateAutoApproval(input: AutoApprovalInput): AutoApprovalEvaluation {
  const rules: AutoApprovalRuleResult[] = [];

  rules.push({
    id: 'risk_tier',
    pass: input.risk.tier === 'low',
    detail: `${input.risk.tier} risk (score ${input.risk.score}); auto-approval requires low`,
  });

  if (!input.hasReviewArtifact) {
    rules.push({ id: 'no_open_high_findings', pass: false, detail: 'no review artifact supplied' });
  } else {
    const blocking = input.findings.filter((finding) => isBlockingFinding(finding));
    rules.push({
      id: 'no_open_high_findings',
      pass: blocking.length === 0,
      detail:
        blocking.length === 0
          ? `${input.findings.length} finding(s), none open high or critical`
          : `${blocking.length} open high/critical finding(s): ${blocking.map((finding) => `${finding.file}:${finding.line}`).join(', ')}`,
    });
  }

  const required = input.checks.filter((check) => check.required !== false);
  const bad = required.filter(
    (check) => check.status !== 'completed' || (check.conclusion ?? '').toLowerCase() !== 'success',
  );
  rules.push({
    id: 'checks_green',
    pass: required.length > 0 && bad.length === 0,
    detail:
      required.length === 0
        ? 'no required checks reported'
        : bad.length === 0
          ? `${required.length} required check(s) green`
          : `checks not green: ${bad.map((check) => `${check.name}=${check.status}/${check.conclusion ?? 'none'}`).join(', ')}`,
  });

  const changedLines = input.files.reduce(
    (total, file) => total + (file.additions ?? 0) + (file.deletions ?? 0),
    0,
  );
  const tooManyFiles = input.files.length > AUTO_APPROVAL_LIMITS.maxFiles;
  const tooManyLines = changedLines > AUTO_APPROVAL_LIMITS.maxChangedLines;
  rules.push({
    id: 'diff_scope',
    pass: !tooManyFiles && !tooManyLines,
    detail: `${input.files.length} file(s), ${changedLines} changed line(s); limit is ${AUTO_APPROVAL_LIMITS.maxFiles} file(s) and ${AUTO_APPROVAL_LIMITS.maxChangedLines} line(s)`,
  });

  return { wouldAutoApprove: rules.every((rule) => rule.pass), rules };
}
