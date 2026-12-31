/**
 * work/state-machine.ts — the Dirgha work-item lifecycle state machine.
 *
 * Dirgha owns the work-item lifecycle; trackers (local, Linear, GitHub, Jira)
 * are connectors that mirror it. This module is the source of truth for the
 * states a work item moves through, who may move it (human, agent, DAG
 * scheduler, connector) and the guards each transition must pass. Every
 * transition emits a signed `dirgha.receipt/v1` record (see
 * `workflow-receipt.ts`).
 *
 * States:
 *   triage → planned → in_progress → in_review → done
 *                ↑          ↓            ↓
 *                └── fail ──┘            ├─ changes_requested → in_progress
 *   any non-terminal ────────────────────→ canceled
 *   done / canceled ── reopen (human) ──→ in_progress
 *
 * `backlog` (a legacy tracker status) normalises to `triage`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { WorkItem, WorkItemStatus } from './types.js';

export type WorkflowState = 'triage' | 'planned' | 'in_progress' | 'in_review' | 'done' | 'canceled';

export const WORKFLOW_STATES: readonly WorkflowState[] = [
  'triage',
  'planned',
  'in_progress',
  'in_review',
  'done',
  'canceled',
];

export type WorkflowEvent =
  | 'accept'
  | 'start'
  | 'fail'
  | 'submit'
  | 'changes_requested'
  | 'merge'
  | 'cancel'
  | 'reopen';

export const WORKFLOW_EVENTS: readonly WorkflowEvent[] = [
  'accept',
  'start',
  'fail',
  'submit',
  'changes_requested',
  'merge',
  'cancel',
  'reopen',
];

export type WorkflowActorKind = 'human' | 'agent' | 'dag' | 'connector';

export const WORKFLOW_ACTOR_KINDS: readonly WorkflowActorKind[] = ['human', 'agent', 'dag', 'connector'];

export interface WorkflowActor {
  kind: WorkflowActorKind;
  name: string;
  model?: string;
  provider?: string;
}

/** A run: one agent/DAG execution attempt bound to a work item. */
export interface WorkflowRunRef {
  id: string;
  branch?: string;
  dag_node?: string;
  dag_run?: string;
  actor?: WorkflowActor;
}

export interface WorkflowPullRequestRef {
  repo: string;
  number: number;
  head_sha: string;
  url?: string;
  base?: string;
}

export type WorkflowReviewVerdict = 'approve' | 'reject' | 'abstain';

export interface WorkflowReviewRecord {
  reviewer: WorkflowActor;
  verdict: WorkflowReviewVerdict;
  head_sha?: string;
  artifact_sha256?: string;
  at?: string;
}

export interface WorkflowMergeDecisionRecord {
  verdict: 'allow' | 'refuse';
  head_sha: string;
  repo?: string;
  pr?: number;
  receipt_sha256?: string;
}

export interface WorkflowFacts {
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  reviews?: readonly WorkflowReviewRecord[];
  merge_decision?: WorkflowMergeDecisionRecord;
}

export interface WorkflowTransitionSpec {
  event: WorkflowEvent;
  from: readonly WorkflowState[];
  to: WorkflowState;
  actors: readonly WorkflowActorKind[];
  receipt: 'required';
  title: string;
}

export const WORKFLOW_TRANSITIONS: readonly WorkflowTransitionSpec[] = [
  {
    event: 'accept',
    from: ['triage'],
    to: 'planned',
    actors: ['human', 'agent', 'dag', 'connector'],
    receipt: 'required',
    title: 'Accept the item into the plan',
  },
  {
    event: 'start',
    from: ['planned'],
    to: 'in_progress',
    actors: ['human', 'agent', 'dag'],
    receipt: 'required',
    title: 'Start a run (DAG claim)',
  },
  {
    event: 'fail',
    from: ['in_progress'],
    to: 'planned',
    actors: ['human', 'agent', 'dag'],
    receipt: 'required',
    title: 'Run failed or lease expired; return to the plan',
  },
  {
    event: 'submit',
    from: ['in_progress'],
    to: 'in_review',
    actors: ['human', 'agent', 'dag'],
    receipt: 'required',
    title: 'Link a pull request and move to review',
  },
  {
    event: 'changes_requested',
    from: ['in_review'],
    to: 'in_progress',
    actors: ['human', 'agent'],
    receipt: 'required',
    title: 'Review requests changes; return to the run',
  },
  {
    event: 'merge',
    from: ['in_review'],
    to: 'done',
    actors: ['human', 'agent', 'dag'],
    receipt: 'required',
    title: 'Merge with an approved review and an allow decision receipt',
  },
  {
    event: 'cancel',
    from: ['triage', 'planned', 'in_progress', 'in_review'],
    to: 'canceled',
    actors: ['human', 'agent', 'dag', 'connector'],
    receipt: 'required',
    title: 'Cancel the item',
  },
  {
    event: 'reopen',
    from: ['done', 'canceled'],
    to: 'in_progress',
    actors: ['human'],
    receipt: 'required',
    title: 'Reopen a closed item',
  },
];

export function transitionForEvent(event: WorkflowEvent): WorkflowTransitionSpec | undefined {
  return WORKFLOW_TRANSITIONS.find((spec) => spec.event === event);
}

export function normalizeWorkflowState(status: WorkItemStatus): WorkflowState {
  return status === 'backlog' ? 'triage' : status;
}

export function isWorkflowState(value: unknown): value is WorkflowState {
  return typeof value === 'string' && (WORKFLOW_STATES as readonly string[]).includes(value);
}

export type WorkflowTransitionErrorCode =
  | 'unknown_event'
  | 'invalid_transition'
  | 'actor_not_allowed'
  | 'guard_failed';

export interface WorkflowGuardResult {
  id: string;
  passed: boolean;
  detail?: string;
}

export interface WorkflowTransitionEvaluation {
  allowed: boolean;
  event: WorkflowEvent;
  from: WorkflowState;
  to: WorkflowState;
  actor: WorkflowActor;
  receipt_required: true;
  guards: WorkflowGuardResult[];
  code?: WorkflowTransitionErrorCode;
  message?: string;
}

export interface WorkflowTransitionRequest {
  item: Pick<WorkItem, 'id' | 'source' | 'externalId' | 'title' | 'status'> & {
    acceptance?: readonly string[];
  };
  event: WorkflowEvent;
  actor: WorkflowActor;
  /** Optional explicit target state; must equal the event's canonical target. */
  to?: WorkflowState;
  reason?: string;
  facts?: WorkflowFacts;
}

const SHA40 = /^[0-9a-f]{40}$/i;
const REPO = /^[^/\s]+\/[^/\s]+$/;

function sameName(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function headMatches(reviewOrDecision: { head_sha?: string }, pr: WorkflowPullRequestRef): boolean {
  const head = reviewOrDecision.head_sha;
  if (!head) return false;
  return head.toLowerCase() === pr.head_sha.toLowerCase();
}

function makerName(facts: WorkflowFacts): string | undefined {
  return facts.run?.actor?.name;
}

function evaluateGuards(request: WorkflowTransitionRequest, actor: WorkflowActor): WorkflowGuardResult[] {
  const facts = request.facts ?? {};
  const reason = request.reason?.trim() ?? '';
  const guards: WorkflowGuardResult[] = [];

  switch (request.event) {
    case 'accept': {
      if (actor.kind === 'agent' || actor.kind === 'dag') {
        const count = request.item.acceptance?.length ?? 0;
        guards.push({
          id: 'acceptance_criteria',
          passed: count > 0,
          detail:
            count > 0
              ? `${count} acceptance criteria recorded`
              : 'agent acceptance requires at least one acceptance criterion on the work item',
        });
      }
      break;
    }
    case 'start': {
      const runId = facts.run?.id?.trim() ?? '';
      guards.push({
        id: 'run_present',
        passed: runId.length > 0,
        detail: runId ? `run ${runId}` : 'start requires a run id (the agent or DAG claim)',
      });
      break;
    }
    case 'fail': {
      guards.push({
        id: 'reason_present',
        passed: reason.length > 0,
        detail: reason ? reason : 'fail requires --reason (failure or lease-expiry detail)',
      });
      break;
    }
    case 'submit': {
      const pr = facts.pr;
      const ok = Boolean(
        pr && REPO.test(pr.repo) && Number.isInteger(pr.number) && pr.number > 0 && SHA40.test(pr.head_sha),
      );
      guards.push({
        id: 'pr_present',
        passed: ok,
        detail: ok
          ? `${pr!.repo}#${pr!.number} @ ${pr!.head_sha.slice(0, 12)}`
          : 'submit requires a pull request (repo owner/name, number, 40-hex head SHA)',
      });
      break;
    }
    case 'changes_requested': {
      const review = facts.reviews?.at(-1);
      guards.push({
        id: 'review_recorded',
        passed: Boolean(review && review.verdict === 'reject'),
        detail: review ? `verdict ${review.verdict}` : 'changes_requested requires a recorded reject review',
      });
      const maker = makerName(facts);
      const independent = Boolean(review && review.reviewer.name.trim() && !sameName(review.reviewer.name, maker));
      guards.push({
        id: 'reviewer_independent',
        passed: independent,
        detail: independent
          ? `reviewer ${review!.reviewer.name}`
          : 'the reviewer must be a different identity from the run maker',
      });
      break;
    }
    case 'merge': {
      const pr = facts.pr;
      if (!pr) {
        guards.push({ id: 'pr_present', passed: false, detail: 'merge requires a linked pull request' });
        break;
      }
      const approvals = (facts.reviews ?? []).filter(
        (review) => review.verdict === 'approve' && headMatches(review, pr),
      );
      guards.push({
        id: 'approved_review',
        passed: approvals.length > 0,
        detail:
          approvals.length > 0
            ? `${approvals.length} approval(s) at ${pr.head_sha.slice(0, 12)}`
            : `merge requires an approve review at head ${pr.head_sha.slice(0, 12)}`,
      });
      const maker = makerName(facts);
      const independent = approvals.some((review) => !sameName(review.reviewer.name, maker));
      guards.push({
        id: 'reviewer_independent',
        passed: independent,
        detail: independent
          ? 'approving reviewer differs from the run maker'
          : 'self-review never satisfies the merge guard',
      });
      const decision = facts.merge_decision;
      const allow = Boolean(
        decision &&
          decision.verdict === 'allow' &&
          decision.head_sha.toLowerCase() === pr.head_sha.toLowerCase() &&
          (!decision.repo || decision.repo === pr.repo) &&
          (decision.pr === undefined || decision.pr === pr.number),
      );
      guards.push({
        id: 'merge_decision_allow',
        passed: allow,
        detail: allow
          ? `allow decision at ${pr.head_sha.slice(0, 12)}`
          : 'merge requires an allow merge-decision receipt at the PR head SHA',
      });
      break;
    }
    case 'cancel': {
      guards.push({
        id: 'reason_present',
        passed: reason.length > 0,
        detail: reason ? reason : 'cancel requires --reason',
      });
      break;
    }
    case 'reopen':
      break;
  }

  return guards;
}

/** Evaluate one transition: state, actor kind and guards. Pure; no I/O. */
export function evaluateWorkflowTransition(request: WorkflowTransitionRequest): WorkflowTransitionEvaluation {
  const from = normalizeWorkflowState(request.item.status);
  const actor = request.actor;
  const base = {
    event: request.event,
    from,
    actor,
    receipt_required: true as const,
  };
  const spec = transitionForEvent(request.event);
  if (!spec) {
    return {
      ...base,
      allowed: false,
      to: from,
      guards: [],
      code: 'unknown_event',
      message: `Unknown workflow event '${String(request.event)}'.`,
    };
  }
  if (request.to !== undefined && !isWorkflowState(request.to)) {
    return {
      ...base,
      allowed: false,
      to: spec.to,
      guards: [],
      code: 'invalid_transition',
      message: `Unknown workflow state '${String(request.to)}'.`,
    };
  }
  if (!spec.from.includes(from) || (request.to !== undefined && request.to !== spec.to)) {
    const target = request.to ?? spec.to;
    return {
      ...base,
      allowed: false,
      to: spec.to,
      guards: [],
      code: 'invalid_transition',
      message: `'${request.event}' is not a valid transition from '${from}' to '${target}'.`,
    };
  }
  if (!spec.actors.includes(actor.kind)) {
    return {
      ...base,
      allowed: false,
      to: spec.to,
      guards: [],
      code: 'actor_not_allowed',
      message: `Actor kind '${actor.kind}' cannot perform '${request.event}'.`,
    };
  }
  if (!actor.name || actor.name.trim().length === 0) {
    return {
      ...base,
      allowed: false,
      to: spec.to,
      guards: [],
      code: 'actor_not_allowed',
      message: 'A transition requires a named actor.',
    };
  }
  const guards = evaluateGuards(request, actor);
  const failed = guards.filter((guard) => !guard.passed);
  if (failed.length > 0) {
    return {
      ...base,
      allowed: false,
      to: spec.to,
      guards,
      code: 'guard_failed',
      message: failed.map((guard) => `${guard.id}: ${guard.detail ?? 'failed'}`).join('; '),
    };
  }
  return { ...base, allowed: true, to: spec.to, guards };
}

/** Machine-readable description of the state machine for docs and `work states --json`. */
export function describeWorkflow(): {
  states: readonly WorkflowState[];
  transitions: readonly WorkflowTransitionSpec[];
} {
  return { states: WORKFLOW_STATES, transitions: WORKFLOW_TRANSITIONS };
}
