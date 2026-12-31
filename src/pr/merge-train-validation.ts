// SPDX-License-Identifier: Apache-2.0

import type { MergeGateInput } from '../merge/gate.js';
import { RISK_TIERS } from './risk.js';

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate untyped queue JSON. The gate retains all semantic authorization decisions. */
export function validateGateEvidence(value: unknown, pr: number): MergeGateInput {
  const fail = (path: string, expected: string): never => {
    throw new Error(`PR #${pr} gate.${path} ${expected}`);
  };
  const record = (value: unknown, path: string): RecordValue => {
    if (!isRecord(value)) throw new Error(`PR #${pr} gate.${path} must be an object`);
    return value;
  };
  const list = (value: unknown, path: string): unknown[] => {
    if (!Array.isArray(value)) throw new Error(`PR #${pr} gate.${path} must be an array`);
    return value;
  };
  const string = (value: unknown, path: string): string => {
    if (typeof value !== 'string') throw new Error(`PR #${pr} gate.${path} must be a string`);
    return value;
  };
  const optionalString = (value: unknown, path: string) => {
    if (value !== undefined) string(value, path);
  };
  const nonNegative = (value: unknown, path: string) => {
    if (!Number.isSafeInteger(value) || (value as number) < 0) fail(path, 'must be a non-negative integer');
  };
  const oneOf = (value: unknown, allowed: readonly string[], path: string) => {
    if (typeof value !== 'string' || !allowed.includes(value)) fail(path, `must be one of ${allowed.join(', ')}`);
  };

  const gate = record(value, '');
  if (gate.pr !== pr) fail('pr', 'must match its queue number');
  for (const key of ['repo', 'author', 'base', 'headSha', 'mergeable']) string(gate[key], key);
  if (typeof gate.isDraft !== 'boolean') fail('isDraft', 'must be a boolean');
  for (const key of ['title', 'diffText', 'changelogPath']) optionalString(gate[key], key);
  if (gate.riskTier !== undefined) oneOf(gate.riskTier, RISK_TIERS, 'riskTier');
  if (gate.requiredApprovals !== undefined) nonNegative(gate.requiredApprovals, 'requiredApprovals');
  if (gate.observe !== undefined && typeof gate.observe !== 'boolean') fail('observe', 'must be a boolean');
  if (gate.labels !== undefined) {
    list(gate.labels, 'labels').forEach((label, i) => string(label, `labels[${i}]`));
  }
  list(gate.checks, 'checks').forEach((value, i) => {
    const check = record(value, `checks[${i}]`);
    const path = `checks[${i}].`;
    string(check.name, `${path}name`);
    string(check.status, `${path}status`);
    if (check.conclusion !== undefined && check.conclusion !== null) string(check.conclusion, `${path}conclusion`);
    if (check.required !== undefined && typeof check.required !== 'boolean') fail(`${path}required`, 'must be a boolean');
  });
  list(gate.reviews, 'reviews').forEach((value, i) => {
    const review = record(value, `reviews[${i}]`);
    for (const key of ['author', 'state']) string(review[key], `reviews[${i}].${key}`);
    for (const key of ['commitId', 'submittedAt']) optionalString(review[key], `reviews[${i}].${key}`);
  });
  list(gate.files, 'files').forEach((value, i) => {
    const file = record(value, `files[${i}]`);
    string(file.path, `files[${i}].path`);
    for (const key of ['additions', 'deletions']) {
      if (file[key] !== undefined) nonNegative(file[key], `files[${i}].${key}`);
    }
  });
  if (gate.policyDecision !== undefined) {
    const decision = record(gate.policyDecision, 'policyDecision');
    oneOf(decision.verdict, ['allow', 'refuse', 'escalate'], 'policyDecision.verdict');
    optionalString(decision.reason, 'policyDecision.reason');
    optionalString(decision.receipt, 'policyDecision.receipt');
  }
  if (gate.independentReviewer !== undefined) {
    const reviewer = record(gate.independentReviewer, 'independentReviewer');
    string(reviewer.name, 'independentReviewer.name');
    optionalString(reviewer.model, 'independentReviewer.model');
    optionalString(reviewer.author, 'independentReviewer.author');
  }
  if (gate.reviewArtifact === undefined) return gate as unknown as MergeGateInput;
  const artifact = record(gate.reviewArtifact, 'reviewArtifact');
  if (artifact.version !== 1) fail('reviewArtifact.version', 'must be 1');
  for (const key of ['base', 'head', 'diffSha256']) string(artifact[key], `reviewArtifact.${key}`);
  list(artifact.files, 'reviewArtifact.files').forEach((value, i) => {
    const file = record(value, `reviewArtifact.files[${i}]`);
    string(file.path, `reviewArtifact.files[${i}].path`);
    for (const key of ['hunks', 'additions', 'deletions']) nonNegative(file[key], `reviewArtifact.files[${i}].${key}`);
  });
  list(artifact.findings, 'reviewArtifact.findings').forEach((value, i) => {
    const finding = record(value, `reviewArtifact.findings[${i}]`);
    const path = `reviewArtifact.findings[${i}]`;
    for (const key of ['id', 'file', 'message']) string(finding[key], `${path}.${key}`);
    if (!Number.isSafeInteger(finding.line) || (finding.line as number) < 1) fail(`${path}.line`, 'must be a positive integer');
    if (typeof finding.confidence !== 'number' || !Number.isFinite(finding.confidence) || finding.confidence < 0 || finding.confidence > 1) fail(`${path}.confidence`, 'must be between 0 and 1');
    oneOf(finding.severity, ['info', 'low', 'medium', 'high', 'critical'], `${path}.severity`);
    oneOf(finding.category, ['correctness', 'security', 'performance', 'style', 'docs', 'tests', 'other'], `${path}.category`);
    oneOf(finding.side, ['new', 'old'], `${path}.side`);
    if (finding.triage !== undefined) oneOf(finding.triage, ['open', 'resolved', 'dismissed', 'acknowledged'], `${path}.triage`);
    if (finding.source !== undefined) oneOf(finding.source, ['annotation', 'model', 'security', 'sarif', 'json'], `${path}.source`);
    optionalString(finding.tool, `${path}.tool`);
    optionalString(finding.triageBy, `${path}.triageBy`);
    if (finding.hunk !== undefined) nonNegative(finding.hunk, `${path}.hunk`);
  });
  list(artifact.steps, 'reviewArtifact.steps').forEach((value, i) => {
    const step = record(value, `reviewArtifact.steps[${i}]`);
    for (const key of ['file', 'header', 'patch']) string(step[key], `reviewArtifact.steps[${i}].${key}`);
    for (const key of ['index', 'hunk', 'newStart', 'newLines', 'additions', 'deletions']) nonNegative(step[key], `reviewArtifact.steps[${i}].${key}`);
  });
  const summary = record(artifact.summary, 'reviewArtifact.summary');
  for (const key of ['files', 'hunks', 'findings']) nonNegative(summary[key], `reviewArtifact.summary.${key}`);
  for (const key of ['bySeverity', 'byCategory', 'byTriage']) {
    if (summary[key] !== undefined) record(summary[key], `reviewArtifact.summary.${key}`);
  }
  return gate as unknown as MergeGateInput;
}

/** Accept the queue shape from JSON; do not apply numeric clamps to unsafe values. */
export function validateTrainPrs(value: unknown): { prs: Array<{ number: number; stackedOn?: number; gate: MergeGateInput }>; maxPrs?: number } {
  if (!isRecord(value)) throw new Error('queue must be an object');
  if (!Array.isArray(value.prs)) throw new Error('queue.prs must be an array');
  if (value.prs.length > 100) throw new Error('queue.prs exceeds the 100-PR queue limit; use maxPrs to skip ready entries');
  const { maxPrs } = value;
  if (maxPrs !== undefined && (!Number.isSafeInteger(maxPrs) || (maxPrs as number) < 1 || (maxPrs as number) > 100)) {
    throw new Error('queue.maxPrs must be a positive integer no greater than 100');
  }
  const seen = new Set<number>();
  const prs = value.prs.map((value: unknown, i) => {
    if (!isRecord(value)) throw new Error('queue entries must be objects');
    const item = value;
    requirePositiveNumber(item.number, `queue.prs[${i}]`);
    const number = item.number as number;
    if (seen.has(number)) throw new Error(`duplicate PR #${number}`);
    seen.add(number);
    if (item.stackedOn !== undefined) requirePositiveNumber(item.stackedOn, `PR #${number}`, 'parent');
    if (!isRecord(item.gate)) throw new Error(`PR #${number} needs a gate object with full merge evidence`);
    const gate = validateGateEvidence(item.gate, number);
    return { number, ...(item.stackedOn === undefined ? {} : { stackedOn: item.stackedOn as number }), gate };
  });
  return { prs, ...(maxPrs === undefined ? {} : { maxPrs: maxPrs as number }) };
}

function requirePositiveNumber(value: unknown, label: string, field = 'number') {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${label} ${field} must be a positive integer`);
}
