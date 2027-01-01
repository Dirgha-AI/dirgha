/**
 * work/workflow-loop.ts — the minimum end-to-end developer workflow:
 * work item → DAG run → pull request → review → merge receipt → done.
 *
 * One function drives a work item through the state machine using only the
 * public engine primitives. The tracker connector mirrors each new state;
 * the forge backend (GitHub) supplies the pull request's head SHA and merge
 * state; every transition and the review carry their own signed receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CanonicalReceipt } from '../receipts/schema.js';
import type { MergeGateResult } from '../pr/receipt.js';
import {
  applyWorkflowTransition,
  recordWorkflowReview,
  signWorkflowMergeDecision,
  type WorkflowSigningKey,
} from './workflow-engine.js';
import { createGitHubForge, type ForgePullRequest, type WorkflowForge } from './workflow-forge.js';
import { foldWorkflowJournal, readWorkflowJournal, writeWorkflowReceipt } from './workflow-journal.js';
import {
  workItemReceiptRef,
  type WorkItemReceiptRef,
} from './workflow-receipt.js';
import {
  normalizeWorkflowState,
  type WorkflowActor,
  type WorkflowEvent,
  type WorkflowMergeDecisionRecord,
  type WorkflowPullRequestRef,
  type WorkflowReviewRecord,
  type WorkflowReviewVerdict,
  type WorkflowRunRef,
  type WorkflowState,
} from './state-machine.js';
import type { WorkItemProvider } from './types.js';

export interface DriveWorkflowStep {
  event: WorkflowEvent | 'review';
  from: WorkflowState;
  to: WorkflowState;
  ok: boolean;
  detail: string;
  receipt_sha256?: string;
}

export interface DriveWorkflowOptions {
  provider: WorkItemProvider;
  cwd: string;
  itemId: string;
  key: WorkflowSigningKey;
  /** Run id (the DAG claim or agent run that owns this attempt). */
  runId: string;
  branch?: string;
  dag?: { node?: string; run?: string };
  /** Forge backend; GitHub is the default. */
  forge?: WorkflowForge;
  pullRequest?: { repo: string; number: number };
  reviewer?: { actor: WorkflowActor; verdict: WorkflowReviewVerdict; artifactSha256?: string };
  /** Record the merge decision and close the item once the PR is merged. */
  complete?: boolean;
  approver?: string;
  now?: () => Date;
}

export interface DriveWorkflowResult {
  work_item: WorkItemReceiptRef;
  state: WorkflowState;
  steps: DriveWorkflowStep[];
  merge_decision_receipt?: CanonicalReceipt;
  merge_decision_file?: string;
  error?: string;
}

export async function driveWorkflow(options: DriveWorkflowOptions): Promise<DriveWorkflowResult> {
  const now = options.now ?? (() => new Date());
  const forge = options.forge ?? createGitHubForge({ cwd: options.cwd });
  const item = await options.provider.get(options.itemId);
  const ref = workItemReceiptRef(item);
  const steps: DriveWorkflowStep[] = [];
  const projection = foldWorkflowJournal(await readWorkflowJournal(options.cwd), item.id);
  let state: WorkflowState = projection.state ?? normalizeWorkflowState(item.status);

  const scheduler: WorkflowActor = { kind: 'dag', name: 'workflow-scheduler' };
  const runner: WorkflowActor = { kind: 'agent', name: `run:${options.runId}` };
  const run: WorkflowRunRef = {
    id: options.runId,
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.dag?.node ? { dag_node: options.dag.node } : {}),
    ...(options.dag?.run ? { dag_run: options.dag.run } : {}),
    actor: runner,
  };

  const refuse = (error: string): DriveWorkflowResult => ({ work_item: ref, state, steps, error });

  type TransitionExtras = {
    reason?: string;
    run?: WorkflowRunRef;
    pr?: WorkflowPullRequestRef;
    review?: WorkflowReviewRecord;
    mergeDecision?: WorkflowMergeDecisionRecord;
  };

  async function transition(
    event: WorkflowEvent,
    actor: WorkflowActor,
    extra: TransitionExtras,
  ): Promise<boolean> {
    const result = await applyWorkflowTransition({
      provider: options.provider,
      cwd: options.cwd,
      itemId: options.itemId,
      event,
      actor,
      key: options.key,
      apply: true,
      now,
      ...extra,
    });
    steps.push({
      event,
      from: result.evaluation.from,
      to: result.evaluation.to,
      ok: result.applied,
      detail: result.applied ? `${event}: ${result.evaluation.from} → ${result.evaluation.to}` : result.evaluation.message ?? 'refused',
      ...(result.receipt ? { receipt_sha256: result.receipt.payload_sha256 } : {}),
    });
    if (result.applied) state = result.state;
    return result.applied;
  }

  if (state === 'triage') {
    const ok = await transition('accept', scheduler, { reason: `workflow driver accepted for run ${options.runId}` });
    if (!ok) return refuse(steps.at(-1)?.detail ?? 'accept refused');
  }

  if (state === 'planned') {
    const ok = await transition('start', runner, { run });
    if (!ok) return refuse(steps.at(-1)?.detail ?? 'start refused');
  }

  if (state === 'in_progress') {
    if (!options.pullRequest) return refuse('a pull request is required to move in_progress → in_review');
    let prRef: ForgePullRequest;
    try {
      prRef = await forge.readPullRequest(options.pullRequest.repo, options.pullRequest.number);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    if (prRef.state === 'closed') return refuse(`pull request ${prRef.repo}#${prRef.number} is closed, not open`);
    const ok = await transition('submit', scheduler, {
      pr: {
        repo: prRef.repo,
        number: prRef.number,
        head_sha: prRef.head_sha,
        ...(prRef.base ? { base: prRef.base } : {}),
        ...(prRef.url ? { url: prRef.url } : {}),
      },
    });
    if (!ok) return refuse(steps.at(-1)?.detail ?? 'submit refused');
  }

  if (state === 'in_review') {
    if (options.reviewer) {
      try {
        const recorded = await recordWorkflowReview({
          provider: options.provider,
          cwd: options.cwd,
          itemId: options.itemId,
          reviewer: options.reviewer.actor,
          verdict: options.reviewer.verdict,
          ...(options.reviewer.artifactSha256 ? { artifactSha256: options.reviewer.artifactSha256 } : {}),
          key: options.key,
          apply: true,
          now,
        });
        steps.push({
          event: 'review',
          from: recorded.state,
          to: recorded.state,
          ok: recorded.recorded,
          detail: `review ${recorded.review.verdict} by ${recorded.review.reviewer.name}`,
          ...(recorded.receipt ? { receipt_sha256: recorded.receipt.payload_sha256 } : {}),
        });
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
    }

    if (options.complete) {
      const fresh = foldWorkflowJournal(await readWorkflowJournal(options.cwd), item.id);
      const pr = fresh.pr;
      if (!pr) return refuse('no pull request is linked to this work item');
      let forgePr: ForgePullRequest;
      try {
        forgePr = await forge.readPullRequest(pr.repo, pr.number);
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      if (forgePr.state !== 'merged') {
        return refuse(`the forge shows ${pr.repo}#${pr.number} is ${forgePr.state}, not merged`);
      }
      const maker = fresh.run?.actor?.name;
      const approval = [...fresh.reviews]
        .reverse()
        .find(
          (review) =>
            review.verdict === 'approve' &&
            (!review.head_sha || review.head_sha.toLowerCase() === pr.head_sha.toLowerCase()),
        );
      const independent = Boolean(
        approval && (!maker || approval.reviewer.name.trim().toLowerCase() !== maker.trim().toLowerCase()),
      );
      const headMatches = forgePr.head_sha.toLowerCase() === pr.head_sha.toLowerCase();
      const gates: MergeGateResult[] = [
        {
          id: 'review.approved',
          status: approval ? 'pass' : 'fail',
          detail: approval ? `${approval.reviewer.name} approved ${pr.head_sha.slice(0, 12)}` : 'no approving review at the PR head',
        },
        {
          id: 'review.independent',
          status: independent ? 'pass' : 'fail',
          detail: independent ? 'approver differs from the run maker' : 'self-review never satisfies the merge gate',
        },
        {
          id: 'forge.merged',
          status: 'pass',
          detail: `${pr.repo}#${pr.number} is merged`,
        },
        {
          id: 'head.match',
          status: headMatches ? 'pass' : 'fail',
          detail: headMatches ? `head ${pr.head_sha}` : `PR head moved to ${forgePr.head_sha}`,
        },
      ];
      if (gates.some((gate) => gate.status === 'fail')) {
        return refuse(gates.filter((gate) => gate.status === 'fail').map((gate) => `${gate.id}: ${gate.detail}`).join('; '));
      }
      const mergeReceipt = signWorkflowMergeDecision({
        workItem: ref,
        repo: pr.repo,
        pr: pr.number,
        headSha: pr.head_sha,
        base: pr.base ?? forgePr.base ?? 'main',
        verdict: 'allow',
        gates,
        ...(options.approver ? { approver: options.approver } : {}),
        key: options.key,
        issuedAt: now().toISOString(),
      });
      const mergeFile = await writeWorkflowReceipt(options.cwd, mergeReceipt);
      const mergeDecision: WorkflowMergeDecisionRecord = {
        verdict: 'allow',
        head_sha: pr.head_sha,
        repo: pr.repo,
        pr: pr.number,
        receipt_sha256: mergeReceipt.payload_sha256,
      };
      const ok = await transition('merge', scheduler, { mergeDecision, pr });
      if (!ok) {
        return { work_item: ref, state, steps, merge_decision_receipt: mergeReceipt, merge_decision_file: mergeFile, error: steps.at(-1)?.detail ?? 'merge refused' };
      }
      return { work_item: ref, state, steps, merge_decision_receipt: mergeReceipt, merge_decision_file: mergeFile };
    }
  }

  return { work_item: ref, state, steps };
}
