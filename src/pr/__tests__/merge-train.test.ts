/**
 * Gate integration and queue-boundary tests for the ordered, non-executing
 * merge train. No forge access; every input is constructed locally.
 */
import { describe, expect, it } from 'vitest';
import {
  parseMergeTrainQueue,
  planMergeTrain,
  PR_MERGE_TRAIN_SCHEMA,
  type MergeTrainPlan,
} from '../merge-train.js';
import { trainPr } from './train-fixture.js';

function byNumber(plan: MergeTrainPlan, number: number) {
  return plan.plan.find((entry) => entry.number === number);
}

function malformedGate(gate: Record<string, unknown>, field: string, raw: string) {
  // These are real nested evidence paths, not advisory keys containing a dot.
  const parts = field.replaceAll('[', '.').replaceAll(']', '').split('.');
  const leaf = parts.pop()!;
  let target = gate;
  for (const part of parts) {
    const next = target[part];
    if (next === null || typeof next !== 'object') throw new Error(`bad test gate path: ${field}`);
    target = next as Record<string, unknown>;
  }
  target[leaf] = JSON.parse(raw);
}

describe('merge train gate integration', () => {
  it('refuses exact-head evidence failures even when coarse queue claims are green', () => {
    const queuePr = {
      ...trainPr(1, {
        gate: {
          checks: [{ name: 'ci', status: 'completed', conclusion: 'neutral', required: false }],
          reviews: [],
          policyDecision: { verdict: 'refuse', reason: 'not approved' },
        },
      }),
      approved: true,
      conflicts: false,
      checks: { passed: 1, required: 1 },
    };
    const plan = planMergeTrain({ prs: [queuePr] });
    expect(plan.schema).toBe(PR_MERGE_TRAIN_SCHEMA);
    expect(plan.mode).toBe('plan');
    expect(plan.ordered).toEqual([]);
    expect(plan.blocked).toEqual([1]);
    expect(byNumber(plan, 1)!.gate.gates.find((gate) => gate.id === 'checks_green_on_head')).toMatchObject({ status: 'fail' });
    expect(plan.plan[0]!.gate.gates.find((gate) => gate.id === 'approvals_bound_to_head')).toMatchObject({ status: 'fail' });
    expect(plan.plan[0]!.reason).toContain('policy_gate: policy refuse: not approved');
  });

  it('propagates a gate refusal through every child while retaining the child verdict', () => {
    const plan = planMergeTrain({ prs: [
      trainPr(1, { gate: { isDraft: true } }),
      trainPr(2, { stackedOn: 1 }),
      trainPr(3, { stackedOn: 2 }),
    ] });
    expect(plan.ordered).toEqual([]);
    expect(plan.blocked).toEqual([1, 2, 3]);
    expect(byNumber(plan, 1)!.gate.verdict).toBe('refuse');
    expect(byNumber(plan, 2)!.gate.verdict).toBe('allow');
    expect(byNumber(plan, 2)!.reason).toContain('not_draft');
    expect(byNumber(plan, 3)!.reason).toContain('parent PR #2 is blocked');
    expect(byNumber(plan, 2)!.position).toBeNull();
  });

  it('orders independent roots deterministically and keeps children behind parents', () => {
    const plan = planMergeTrain({ prs: [
      trainPr(40), trainPr(30), trainPr(20, { stackedOn: 10 }), trainPr(10), trainPr(5),
    ] });
    expect(plan.ordered).toEqual([5, 10, 20, 30, 40]);
    expect(plan.plan.map((entry) => entry.position)).toEqual([1, 2, 3, 4, 5]);
    expect(byNumber(plan, 20)!.dependsOn).toEqual([10]);
  });

  it('evaluates every record, including missing parents and capacity-skipped PRs', () => {
    const plan = planMergeTrain({ prs: [
      trainPr(1), trainPr(2), trainPr(3, { stackedOn: 999 }),
    ], maxPrs: 1 });
    expect(plan.ordered).toEqual([1]);
    expect(plan.skipped).toEqual([2]);
    expect(plan.blocked).toEqual([3]);
    expect(plan.plan).toHaveLength(3);
    expect(byNumber(plan, 2)!.gate.verdict).toBe('allow');
    expect(byNumber(plan, 2)!.action).toBe('skip');
    expect(byNumber(plan, 2)!.reason).toContain('beyond maxPrs');
    expect(plan.plan.every((entry) => entry.gate.gates.length === 10)).toBe(true);
    expect(plan.plan.every((entry) => entry.executed === false)).toBe(true);
  });

  it('rejects duplicate identifiers, identity mismatches and cycles', () => {
    expect(() => planMergeTrain({ prs: [trainPr(1), trainPr(1)] })).toThrow('duplicate');
    expect(() => planMergeTrain({ prs: [{ ...trainPr(1), gate: { ...trainPr(1).gate, pr: 2 } }] })).toThrow('gate.pr must match');
    expect(() => planMergeTrain({ prs: [trainPr(1)], maxPrs: 0 })).toThrow('positive integer');
    expect(() => planMergeTrain({ prs: [trainPr(1)], maxPrs: 1.5 })).toThrow('positive integer');
    const cycle = planMergeTrain({ prs: [trainPr(1, { stackedOn: 2 }), trainPr(2, { stackedOn: 1 })] });
    expect(cycle.ordered).toEqual([]);
    expect(cycle.blocked).toEqual([1, 2]);
    expect(cycle.plan.every((entry) => entry.position === null)).toBe(true);
  });

  it('blocks a conflicting head and reports the real mergeable gate', () => {
    const plan = planMergeTrain({ prs: [trainPr(1, { gate: { mergeable: 'CONFLICTING' } })] });
    expect(plan.ordered).toEqual([]);
    expect(plan.plan[0]!.gate.gates.find((gate) => gate.id === 'mergeable')).toMatchObject({ status: 'fail' });
    expect(plan.plan[0]!.reason).toContain('CONFLICTING');
  });
});

describe('merge train untyped queue input', () => {
  it('does not treat legacy boolean-looking fields as merge evidence', () => {
    const input = parseMergeTrainQueue(JSON.parse(JSON.stringify({ prs: [
      { ...trainPr(8), approved: false, conflicts: true, checks: 'failed' },
      { ...trainPr(9), stackedOn: 8 },
    ] })));
    const plan = planMergeTrain(input);
    expect(plan.ordered).toEqual([8, 9]);
    expect(plan.plan.every((entry) => entry.gate.verdict === 'allow')).toBe(true);
  });

  it('rejects queues larger than the order ceiling rather than silently truncating them', () => {
    expect(() => planMergeTrain({ prs: Array.from({ length: 101 }, (_, i) => trainPr(i + 1)) })).toThrow('100-PR queue limit');
  });

  it.each([
    [-1],
    ['0'],
    [1.5],
  ])('refuses an invalid approval floor %j before it can bypass the gate', (requiredApprovals) => {
    expect(() => parseMergeTrainQueue(JSON.parse(JSON.stringify({
      prs: [trainPr(1, { gate: { requiredApprovals: requiredApprovals as number } })],
    })))).toThrow('gate.requiredApprovals must be a non-negative integer');
  });

  it.each([
    ['checks.0', 0, 'gate.checks[0]'],
    ['reviews.0', 0, 'gate.reviews[0]'],
    ['files.0', 0, 'gate.files[0]'],
    ['labels', 0, 'gate.labels'],
    ['labels', ['feature', 1], 'gate.labels'],
    ['riskTier', 'not-a-risk-tier', 'gate.riskTier'],
    ['isDraft', 'false', 'gate.isDraft'],
    ['observe', 'false', 'gate.observe'],
  ])('rejects scalar evidence decoded from untrusted queue JSON %#', (field, value, expected) => {
    const gate = JSON.parse(JSON.stringify(trainPr(1).gate)) as Record<string, unknown>;
    malformedGate(gate, field, JSON.stringify(value));
    expect(() => parseMergeTrainQueue({ prs: [{ number: 1, gate }] })).toThrow(expected);
  });

  it.each([
    ['checks', [{ name: 'ci', status: 123, conclusion: 'success', required: true }], 'gate.checks[0].status'],
    ['reviews', [{ state: 123, author: 'octocat', commitId: 'reviewed-sha', submittedAt: '2026-12-31T00:00:00Z' }], 'gate.reviews[0].state'],
    ['files', [{ additions: 1, deletions: 0 }], 'gate.files[0].path'],
    ['policyDecision', {}, 'gate.policyDecision.verdict'],
    ['independentReviewer', { name: 'independent', model: 1 }, 'gate.independentReviewer.model'],
    ['reviewArtifact', {}, 'gate.reviewArtifact.version'],
    ['reviewArtifact', { version: 1, base: {}, headSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64), findings: [], changedFiles: [] }, 'gate.reviewArtifact.base'],
  ])('rejects malformed nested gate evidence instead of coercing it %#', (field, value, expected) => {
    const gate = JSON.parse(JSON.stringify(trainPr(1).gate)) as Record<string, unknown>;
    malformedGate(gate, field, JSON.stringify(value));
    expect(() => parseMergeTrainQueue({ prs: [{ number: 1, gate }] })).toThrow(expected);
  });

  it('rejects non-finite finding confidence before gate evaluation', () => {
    const gate = trainPr(1).gate;
    gate.reviewArtifact!.findings = [{
      id: 'F1', file: 'CHANGELOG.md', line: 1, severity: 'low',
      category: 'correctness', confidence: Number.NaN, message: 'fixture', side: 'new',
    }];
    expect(() => parseMergeTrainQueue({ prs: [{ number: 1, gate }] })).toThrow('gate.reviewArtifact.findings[0].confidence');
  });
  it.each([
    [{ prs: null }, 'queue.prs must be an array'],
    [{ prs: [{ number: 123.5, gate: {} }] }, 'positive integer'],
    [{ prs: [{}] }, 'positive integer'],
    [{ prs: [{ number: 1 }] }, 'needs a gate object'],
    [{ prs: [{ ...trainPr(1), gate: { ...trainPr(1).gate, pr: 2 } }] }, 'gate.pr must match'],
    [{ prs: [{ ...trainPr(1), gate: { ...trainPr(1).gate, isDraft: 'false' } }] }, 'gate.isDraft must be a boolean'],
    [{ prs: [{ ...trainPr(1), stackedOn: '2' }] }, 'parent must be a positive integer'],
    [{ prs: [trainPr(1), trainPr(1)] }, 'duplicate PR #1'],
    [{ prs: [trainPr(1)], maxPrs: 0 }, 'maxPrs must be a positive integer'],
  ])('fails closed at the untyped boundary %#', (value, expected) => {
    expect(() => parseMergeTrainQueue(value)).toThrow(expected as string);
  });
});
