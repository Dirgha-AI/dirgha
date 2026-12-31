/**
 * merge/gate.ts — deterministic merge gate for agent-authored pull requests.
 *
 * Every gate returns pass/fail/skip with a human-readable detail. The verdict
 * is `allow` only when no gate failed; the caller signs a
 * `pr.merge.decision` receipt and only then may run
 * `gh pr merge --match-head-commit <sha>`.
 *
 * The gate is pure: PR metadata, diff, review artifact and policy decision
 * are inputs, so tests and dry runs never touch the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from 'node:crypto';
import type { ReviewArtifact } from '../pr/types.js';
import { scorePrRisk, type PrRiskScore, type RiskTier } from '../pr/risk.js';
import { isBlockingFinding } from '../pr/triage.js';
import { evaluateAutoApproval, type AutoApprovalEvaluation } from './auto-approve.js';

export type { RiskTier };

export interface PrCheck {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: string | null;
  required?: boolean;
}

export interface PrReview {
  author: string;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING' | string;
  commitId?: string;
  submittedAt?: string;
}

export interface PrFile {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface PolicyDecision {
  verdict: 'allow' | 'refuse' | 'escalate';
  reason?: string;
  receipt?: string;
}

export interface IndependentReviewer {
  name: string;
  model?: string;
  author?: string;
}

export interface MergeGateInput {
  repo: string;
  pr: number;
  title?: string;
  author: string;
  base: string;
  headSha: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | string;
  isDraft: boolean;
  checks: PrCheck[];
  reviews: PrReview[];
  files: PrFile[];
  diffText?: string;
  reviewArtifact?: ReviewArtifact;
  changelogPath?: string;
  policyDecision?: PolicyDecision;
  independentReviewer?: IndependentReviewer;
  riskTier?: RiskTier;
  requiredApprovals?: number;
  /** PR labels used by the deterministic risk score. */
  labels?: string[];
  /** Observe mode: record what the auto-approval rules would have decided. */
  observe?: boolean;
}

export interface MergeGateResult {
  id: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
}

export interface MergeGateEvaluation {
  verdict: 'allow' | 'refuse';
  gates: MergeGateResult[];
  reasons: string[];
  headSha: string;
  requiredApprovals: number;
  /** Deterministic risk score from the changed paths and labels. */
  risk: PrRiskScore;
  /** Present only when observe mode was requested. */
  observe?: AutoApprovalEvaluation;
}

const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'openai-style key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github classic token', pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: 'github fine-grained token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'aws access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'private key block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'bearer token', pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/ },
  { name: 'token query parameter', pattern: /[?&]token=[A-Za-z0-9._-]{16,}/ },
];

export function defaultRequiredApprovals(riskTier: RiskTier): number {
  switch (riskTier) {
    case 'low':
      return 0;
    case 'medium':
      return 1;
    case 'high':
    case 'very_high':
      return 2;
  }
}

export function scanDiffForSecrets(diffText: string): Array<{ name: string; line: string }> {
  const hits: Array<{ name: string; line: string }> = [];
  for (const raw of diffText.split(/\r?\n/)) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
    const line = raw.slice(1);
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) hits.push({ name, line: line.slice(0, 120) });
    }
  }
  return hits;
}

export function evaluateMergeGate(input: MergeGateInput): MergeGateEvaluation {
  const gates: MergeGateResult[] = [];
  const scored = scorePrRisk({ files: input.files, ...(input.labels ? { labels: input.labels } : {}) });
  const riskTier = input.riskTier ?? scored.tier;
  const requiredApprovals = input.requiredApprovals ?? defaultRequiredApprovals(riskTier);
  const changelogPath = input.changelogPath ?? 'CHANGELOG.md';

  const push = (id: string, status: MergeGateResult['status'], detail: string) => {
    gates.push({ id, status, detail });
  };

  // 1. Head SHA must be a full commit SHA.
  if (/^[0-9a-f]{40}$/i.test(input.headSha)) {
    push('head_sha', 'pass', `head ${input.headSha}`);
  } else {
    push('head_sha', 'fail', `head SHA '${input.headSha}' is not a 40-character commit SHA`);
  }

  // 2. Not a draft.
  push('not_draft', input.isDraft ? 'fail' : 'pass', input.isDraft ? 'pull request is a draft' : 'ready for review');

  // 3. Mergeable.
  if (input.mergeable === 'MERGEABLE') push('mergeable', 'pass', 'no conflicts');
  else push('mergeable', 'fail', `mergeable state is ${input.mergeable}`);

  // 4. Required checks green on the exact head.
  const requiredChecks = input.checks.filter((check) => check.required !== false);
  if (requiredChecks.length === 0) {
    push('checks_green_on_head', 'fail', 'no checks reported for the head commit');
  } else {
    const bad = requiredChecks.filter(
      (check) => check.status !== 'completed' || (check.conclusion ?? '').toLowerCase() !== 'success',
    );
    if (bad.length === 0) {
      push('checks_green_on_head', 'pass', `${requiredChecks.length} required check(s) green on head`);
    } else {
      push(
        'checks_green_on_head',
        'fail',
        `checks not green on head: ${bad.map((check) => `${check.name}=${check.status}/${check.conclusion ?? 'none'}`).join(', ')}`,
      );
    }
  }

  // 5. No open high/critical findings in the review artifact, bound to the PR diff.
  if (!input.reviewArtifact) {
    push('no_open_high_findings', 'fail', 'no review artifact supplied');
  } else if (typeof input.diffText !== 'string') {
    push('no_open_high_findings', 'fail', 'no diff supplied to bind the review artifact');
  } else {
    const diffDigest = createHash('sha256').update(input.diffText).digest('hex');
    if (diffDigest !== input.reviewArtifact.diffSha256) {
      push(
        'no_open_high_findings',
        'fail',
        `review artifact diff digest does not match the PR diff (artifact ${input.reviewArtifact.diffSha256.slice(0, 12)}, diff ${diffDigest.slice(0, 12)})`,
      );
    } else {
      const high = input.reviewArtifact.findings.filter((finding) => isBlockingFinding(finding));
      const triaged = input.reviewArtifact.findings.filter(
        (finding) =>
          (finding.severity === 'high' || finding.severity === 'critical') &&
          finding.triage !== undefined &&
          finding.triage !== 'open',
      );
      if (high.length === 0) {
        push(
          'no_open_high_findings',
          'pass',
          `${input.reviewArtifact.findings.length} finding(s), none open high or critical${triaged.length > 0 ? ` (${triaged.length} triaged)` : ''}`,
        );
      } else {
        push(
          'no_open_high_findings',
          'fail',
          `${high.length} open high/critical finding(s): ${high.map((finding) => `${finding.file}:${finding.line}`).join(', ')}`,
        );
      }
    }
  }

  // 6. Independent reviewer (not the author).
  if (!input.independentReviewer || !input.independentReviewer.name) {
    push('independent_review', 'fail', 'no independent reviewer recorded');
  } else if (input.independentReviewer.name.toLowerCase() === input.author.toLowerCase()) {
    push('independent_review', 'fail', `reviewer '${input.independentReviewer.name}' is the author`);
  } else {
    push(
      'independent_review',
      'pass',
      `reviewed by ${input.independentReviewer.name}${input.independentReviewer.model ? ` (${input.independentReviewer.model})` : ''}`,
    );
  }

  // COMMENTED/PENDING do not withdraw a submitted decision. Ignore DISMISSED
  // in the active-review fold: GitHub mutates the dismissed review itself, and
  // this compact representation has no review id to distinguish it from other
  // decisions by the same author. A lone dismissed change request therefore
  // leaves no outstanding CHANGES_REQUESTED; ambiguous mixed histories fail
  // closed until a later exact-head approval.
  const latestByReviewer = new Map<string, PrReview>();
  const requestedByReviewer = new Map<string, string>();
  const staleReapprovals = new Map<string, string>();
  for (const review of input.reviews) {
    const key = review.author.trim().toLowerCase();
    if (review.state === 'CHANGES_REQUESTED') {
      requestedByReviewer.set(key, review.author);
      staleReapprovals.delete(key);
    } else if (review.state === 'APPROVED' && requestedByReviewer.has(key)) {
      if (review.commitId?.toLowerCase() === input.headSha.toLowerCase()) staleReapprovals.delete(key);
      else staleReapprovals.set(key, review.author);
    }
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') {
      latestByReviewer.set(key, review);
    }
  }
  const latestDecisions = [...latestByReviewer.values()];
  const changeRequests = latestDecisions.filter((review) => review.state === 'CHANGES_REQUESTED');
  if (changeRequests.length > 0 || staleReapprovals.size > 0) {
    const requests = changeRequests.length > 0
      ? `outstanding changes requested by ${changeRequests.map((review) => review.author).sort().join(', ')}`
      : '';
    const stale = staleReapprovals.size > 0
      ? `re-approval not bound to head from ${[...staleReapprovals.values()].sort().join(', ')}`
      : '';
    push(
      'no_outstanding_change_requests',
      'fail',
      `${[requests, stale].filter(Boolean).join('; ')}; resolve with a later exact-head approval or dismissal`,
    );
  } else {
    push('no_outstanding_change_requests', 'pass', 'no outstanding changes-requested review');
  }
  const approvals = latestDecisions.filter(
    (review) =>
      review.state === 'APPROVED' &&
      typeof review.commitId === 'string' &&
      review.commitId.toLowerCase() === input.headSha.toLowerCase(),
  );
  const staleApprovals = latestDecisions.filter(
    (review) =>
      review.state === 'APPROVED' &&
      (!review.commitId || review.commitId.toLowerCase() !== input.headSha.toLowerCase()),
  );
  if (approvals.length >= requiredApprovals) {
    push(
      'approvals_bound_to_head',
      'pass',
      `${approvals.length} approval(s) bound to head; ${requiredApprovals} required for ${riskTier} risk`,
    );
  } else {
    push(
      'approvals_bound_to_head',
      'fail',
      `${approvals.length} approval(s) bound to head, ${requiredApprovals} required for ${riskTier} risk${staleApprovals.length > 0 ? ` (${staleApprovals.length} stale approval(s) on older commits)` : ''}`,
    );
  }

  // 8. Changelog entry.
  const changedPaths = input.files.map((file) => file.path);
  const diffMentionsChangelog = typeof input.diffText === 'string' && input.diffText.includes(`b/${changelogPath}`);
  if (changedPaths.length === 0 && typeof input.diffText !== 'string') {
    push('changelog', 'fail', 'no changed files or diff supplied');
  } else if (changedPaths.includes(changelogPath) || diffMentionsChangelog) {
    push('changelog', 'pass', `${changelogPath} updated`);
  } else {
    push('changelog', 'fail', `${changelogPath} was not updated`);
  }

  // 9. Secret scan of the diff.
  if (typeof input.diffText !== 'string') {
    push('secret_scan', 'fail', 'no diff supplied for secret scan');
  } else {
    const hits = scanDiffForSecrets(input.diffText);
    if (hits.length === 0) push('secret_scan', 'pass', 'no secret patterns in added lines');
    else push('secret_scan', 'fail', `possible secret(s) in added lines: ${hits.map((hit) => hit.name).join(', ')}`);
  }

  // 10. Policy gate (optional input; fail closed when it refuses or escalates).
  if (!input.policyDecision) {
    push('policy_gate', 'skip', 'no policy decision supplied');
  } else if (input.policyDecision.verdict === 'allow') {
    push('policy_gate', 'pass', `policy allowed${input.policyDecision.receipt ? ` (${input.policyDecision.receipt})` : ''}`);
  } else {
    push(
      'policy_gate',
      'fail',
      `policy ${input.policyDecision.verdict}${input.policyDecision.reason ? `: ${input.policyDecision.reason}` : ''}`,
    );
  }

  const failed = gates.filter((gate) => gate.status === 'fail');
  const verdict: MergeGateEvaluation['verdict'] = failed.length === 0 ? 'allow' : 'refuse';
  const risk = { ...scored, tier: riskTier };
  const evaluation: MergeGateEvaluation = {
    verdict,
    gates,
    reasons: failed.map((gate) => `${gate.id}: ${gate.detail}`),
    headSha: input.headSha,
    requiredApprovals,
    risk,
  };
  if (input.observe === true) {
    evaluation.observe = evaluateAutoApproval({
      risk,
      findings: input.reviewArtifact?.findings ?? [],
      checks: input.checks,
      files: input.files,
      hasReviewArtifact:
        typeof input.diffText === 'string' &&
        input.reviewArtifact?.diffSha256 === createHash('sha256').update(input.diffText).digest('hex'),
    });
  }
  return evaluation;
}
