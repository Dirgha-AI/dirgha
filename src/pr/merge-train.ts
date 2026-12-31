// Deterministic, non-executing merge train (B6/G5).
/**
 * This is a planner, not a forge adapter. For every queue entry, evaluate the
 * real merge gate, then order passing PRs behind their stacked parents. A
 * refused or missing parent blocks its child even if the child's own gate
 * passes. No branch, remote, worktree or forge state is changed here.
 *
 * Input each PR as `{ number, stackedOn?, gate: MergeGateInput }`. `gate.pr`
 * must equal `number`; the queue shape keeps branch/order metadata separate
 * from the complete evidence the gate needs. The matrix's "merge gate" means
 * the full evidence set (head SHA, checks, reviews, diff/review artifact,
 * independent review, changelog and optional policy), not just a green-check
 * or approved boolean. Offline queue fixtures are supported directly.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  evaluateMergeGate,
  type MergeGateEvaluation,
  type MergeGateInput,
} from '../merge/gate.js';
import { validateTrainPrs } from './merge-train-validation.js';

export const PR_MERGE_TRAIN_SCHEMA = 'dirgha.pr-merge-train.v1' as const;

export interface MergeTrainPr {
  /** Queue identity. Must be unique and match gate.pr exactly. */
  number: number;
  /** PR number this PR is stacked on. Parent always precedes the child. */
  stackedOn?: number;
  /** Live/offline forge evidence for the one real gate implementation. */
  gate: MergeGateInput;
}

export interface MergeTrainInput {
  prs: MergeTrainPr[];
  /** Maximum number of ready PRs in the ordered plan (default 20). */
  maxPrs?: number;
}

export interface MergeTrainEntry {
  number: number;
  position: number | null;
  action: 'merge' | 'skip' | 'block';
  reason: string;
  dependsOn: number[];
  /** Authorization decision for the exact gate head in this plan. */
  gate: MergeGateEvaluation;
  /** Included by sequence to explicitly separate evaluation from execution. */
  executed: false;
}

export interface MergeTrainPlan {
  schema: typeof PR_MERGE_TRAIN_SCHEMA;
  ordered: number[];
  blocked: number[];
  skipped: number[];
  plan: MergeTrainEntry[];
  /** The planner never executes or approves a merge. */
  mode: 'plan';
}

/** Convert an untyped CLI/queue payload into validated train inputs. */
export function parseMergeTrainQueue(value: unknown): MergeTrainInput {
  return validateTrainPrs(value);
}

/**
 * Evaluate every PR independently first with evaluateMergeGate (the same
 * behavior as `merge check`); there is no implicit bypass for fixtures. Then
 * respect dependency closure: a refused or absent parent blocks descendants.
 */
export function planMergeTrain(input: MergeTrainInput): MergeTrainPlan {
  const queueInput: unknown = input;
  const { prs } = parseMergeTrainQueue(queueInput);
  const maxPrs = input.maxPrs ?? 20;
  const byNumber = new Map(prs.map((pr) => [pr.number, pr]));
  if (byNumber.size !== prs.length) throw new Error('duplicate PR number');
  for (const pr of prs) {
    if (pr.gate.pr !== pr.number) throw new Error(`PR #${pr.number} gate.pr mismatch`);
  }
  const gates = new Map(prs.map((pr) => [pr.number, evaluateMergeGate(pr.gate)]));

  const visiting = new Set<number>();
  const entries = new Map<number, MergeTrainEntry>();
  const evaluate = (pr: MergeTrainPr): MergeTrainEntry => {
    const cached = entries.get(pr.number);
    if (cached) return cached;
    const parent = pr.stackedOn;
    const dependsOn = parent === undefined ? [] : [parent];
    const gate = gates.get(pr.number)!;
    const blocked = (reason: string): MergeTrainEntry => ({
      number: pr.number, position: null, action: 'block', reason, dependsOn, gate, executed: false,
    });
    if (visiting.has(pr.number)) return blocked('dependency cycle');
    visiting.add(pr.number);
    let entry: MergeTrainEntry;
    if (gate.verdict !== 'allow') {
      entry = blocked(`merge gate refused: ${gate.reasons.join('; ') || 'unknown reason'}`);
    } else if (parent !== undefined) {
      const parentPr = byNumber.get(parent);
      if (!parentPr) {
        entry = blocked(`parent PR #${parent} is missing from the queue`);
      } else {
        const parentEntry = evaluate(parentPr);
        entry = parentEntry.action === 'merge'
          ? { number: pr.number, position: null, action: 'merge', reason: `ready after #${parent}`, dependsOn, gate, executed: false }
          : blocked(`parent PR #${parent} is blocked: ${parentEntry.reason}`);
      }
    } else {
      entry = { number: pr.number, position: null, action: 'merge', reason: 'ready (merge gate allow)', dependsOn, gate, executed: false };
    }
    visiting.delete(pr.number);
    entries.set(pr.number, entry);
    return entry;
  };
  for (const pr of prs) evaluate(pr);

  // Stable numeric topological order: independent roots sort by PR number;
  // a child is eligible only after all of its ready dependencies.
  const ready = new Set(prs.filter((pr) => entries.get(pr.number)!.action === 'merge').map((pr) => pr.number));
  const ordered: number[] = [];
  while (ready.size > 0) {
    const next = [...ready].filter((number) => {
      const pr = byNumber.get(number)!;
      const parent = pr.stackedOn;
      return parent === undefined || !ready.has(parent);
    }).sort((a, b) => a - b)[0];
    if (next === undefined) { // validated dependency cycle; never execute it
      for (const number of ready) entries.set(number, { ...entries.get(number)!, position: null, action: 'block', reason: 'dependency cycle' });
      break;
    }
    ordered.push(next);
    ready.delete(next);
  }
  const selected = ordered.slice(0, maxPrs);
  const skipped = ordered.slice(maxPrs);
  const result: MergeTrainEntry[] = [];
  selected.forEach((number, index) => result.push({ ...entries.get(number)!, position: index + 1 }));
  for (const number of skipped) result.push({ ...entries.get(number)!, action: 'skip', reason: `beyond maxPrs (${maxPrs})` });
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    const entry = entries.get(pr.number)!;
    if (!ordered.includes(pr.number) || entry.action === 'block') result.push(entry);
  }
  const blocked = result.filter((entry) => entry.action === 'block').map((entry) => entry.number);
  return { schema: PR_MERGE_TRAIN_SCHEMA, ordered: selected, blocked, skipped, plan: result, mode: 'plan' };
}
