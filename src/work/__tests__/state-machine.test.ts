import { describe, expect, it } from 'vitest';
import {
  WORKFLOW_EVENTS,
  WORKFLOW_STATES,
  WORKFLOW_TRANSITIONS,
  describeWorkflow,
  evaluateWorkflowTransition,
  normalizeWorkflowState,
  type WorkflowActor,
  type WorkflowFacts,
  type WorkflowTransitionRequest,
} from '../state-machine.js';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

const HUMAN: WorkflowActor = { kind: 'human', name: 'salik' };
const AGENT: WorkflowActor = { kind: 'agent', name: 'maker-1' };
const DAG: WorkflowActor = { kind: 'dag', name: 'workflow-scheduler' };
const CONNECTOR: WorkflowActor = { kind: 'connector', name: 'linear-sync' };

function item(status: WorkflowTransitionRequest['item']['status'], acceptance: string[] = ['tests pass']) {
  return {
    id: 'local:local-1',
    source: 'local' as const,
    externalId: 'local-1',
    title: 'Fix parser',
    status,
    acceptance,
  };
}

function request(
  status: WorkflowTransitionRequest['item']['status'],
  event: WorkflowTransitionRequest['event'],
  actor: WorkflowActor = HUMAN,
  facts: WorkflowFacts = {},
  extra: Partial<WorkflowTransitionRequest> = {},
): WorkflowTransitionRequest {
  return { item: item(status), event, actor, facts, ...extra };
}

const PR = { repo: 'Dirgha-AI/dirgha', number: 12, head_sha: SHA };
const APPROVE = {
  reviewer: { kind: 'agent' as const, name: 'reviewer-1' },
  verdict: 'approve' as const,
  head_sha: SHA,
};
const RUN = { id: 'run-1', actor: AGENT };
const ALLOW_DECISION = { verdict: 'allow' as const, head_sha: SHA, repo: PR.repo, pr: PR.number };

describe('workflow state machine', () => {
  it('documents every state and event and requires a receipt on every transition', () => {
    const described = describeWorkflow();
    expect(described.states).toEqual(WORKFLOW_STATES);
    for (const event of WORKFLOW_EVENTS) {
      const spec = WORKFLOW_TRANSITIONS.find((entry) => entry.event === event);
      expect(spec, event).toBeDefined();
      expect(spec!.receipt).toBe('required');
      expect(spec!.from.length).toBeGreaterThan(0);
      expect(spec!.actors.length).toBeGreaterThan(0);
    }
  });

  it('normalises the legacy backlog status to triage', () => {
    expect(normalizeWorkflowState('backlog')).toBe('triage');
    expect(normalizeWorkflowState('in_review')).toBe('in_review');
  });

  it('runs the happy path triage → planned → in_progress → in_review → done', () => {
    const accept = evaluateWorkflowTransition(request('triage', 'accept', DAG));
    expect(accept.allowed).toBe(true);
    expect(accept.to).toBe('planned');
    expect(accept.receipt_required).toBe(true);

    const start = evaluateWorkflowTransition(request('planned', 'start', AGENT, { run: RUN }));
    expect(start.allowed).toBe(true);
    expect(start.to).toBe('in_progress');

    const submit = evaluateWorkflowTransition(request('in_progress', 'submit', AGENT, { run: RUN, pr: PR }));
    expect(submit.allowed).toBe(true);
    expect(submit.to).toBe('in_review');

    const merge = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, {
        run: RUN,
        pr: PR,
        reviews: [APPROVE],
        merge_decision: ALLOW_DECISION,
      }),
    );
    expect(merge.allowed).toBe(true);
    expect(merge.to).toBe('done');
    expect(merge.guards.every((guard) => guard.passed)).toBe(true);
  });

  it('rejects an unknown event, a wrong source state and a mismatched target', () => {
    const unknown = evaluateWorkflowTransition(request('planned', 'teleport' as never, HUMAN));
    expect(unknown.allowed).toBe(false);
    expect(unknown.code).toBe('unknown_event');

    const wrongFrom = evaluateWorkflowTransition(request('triage', 'merge', HUMAN));
    expect(wrongFrom.allowed).toBe(false);
    expect(wrongFrom.code).toBe('invalid_transition');

    const wrongTo = evaluateWorkflowTransition(request('triage', 'accept', HUMAN, {}, { to: 'done' }));
    expect(wrongTo.allowed).toBe(false);
    expect(wrongTo.code).toBe('invalid_transition');
  });

  it('enforces who may transition', () => {
    expect(evaluateWorkflowTransition(request('done', 'reopen', AGENT)).code).toBe('actor_not_allowed');
    expect(evaluateWorkflowTransition(request('done', 'reopen', HUMAN)).allowed).toBe(true);
    expect(evaluateWorkflowTransition(request('in_review', 'merge', CONNECTOR, { run: RUN, pr: PR })).code).toBe('actor_not_allowed');
    expect(evaluateWorkflowTransition(request('triage', 'accept', CONNECTOR)).allowed).toBe(true);
    const nameless = evaluateWorkflowTransition(request('triage', 'accept', { kind: 'human', name: '  ' }));
    expect(nameless.allowed).toBe(false);
    expect(nameless.code).toBe('actor_not_allowed');
  });

  it('requires acceptance criteria before an agent can accept an item', () => {
    const without = evaluateWorkflowTransition({ ...request('triage', 'accept', AGENT), item: item('triage', []) });
    expect(without.allowed).toBe(false);
    expect(without.code).toBe('guard_failed');
    expect(without.guards.find((guard) => guard.id === 'acceptance_criteria')?.passed).toBe(false);

    const human = evaluateWorkflowTransition({ ...request('triage', 'accept', HUMAN), item: item('triage', []) });
    expect(human.allowed).toBe(true);
  });

  it('requires a run to start, a reason to fail or cancel, and a PR with a 40-hex head to submit', () => {
    expect(evaluateWorkflowTransition(request('planned', 'start', AGENT)).code).toBe('guard_failed');
    expect(evaluateWorkflowTransition(request('in_progress', 'fail', AGENT, { run: RUN })).code).toBe('guard_failed');
    expect(evaluateWorkflowTransition(request('in_progress', 'fail', AGENT, { run: RUN }, { reason: 'lease expired' })).allowed).toBe(true);
    expect(evaluateWorkflowTransition(request('in_progress', 'cancel', AGENT)).code).toBe('guard_failed');
    expect(evaluateWorkflowTransition(request('planned', 'cancel', HUMAN, {}, { reason: 'duplicate' })).to).toBe('canceled');

    const badSha = evaluateWorkflowTransition(
      request('in_progress', 'submit', AGENT, { run: RUN, pr: { ...PR, head_sha: 'not-a-sha' } }),
    );
    expect(badSha.code).toBe('guard_failed');
    expect(badSha.guards.find((guard) => guard.id === 'pr_present')?.passed).toBe(false);
  });

  it('requires an independent reviewer for changes_requested', () => {
    const noReview = evaluateWorkflowTransition(request('in_review', 'changes_requested', HUMAN, { run: RUN, pr: PR }));
    expect(noReview.code).toBe('guard_failed');

    const selfReview = evaluateWorkflowTransition(
      request('in_review', 'changes_requested', HUMAN, {
        run: RUN,
        pr: PR,
        reviews: [{ reviewer: AGENT, verdict: 'reject', head_sha: SHA }],
      }),
    );
    expect(selfReview.allowed).toBe(false);
    expect(selfReview.guards.find((guard) => guard.id === 'reviewer_independent')?.passed).toBe(false);

    const valid = evaluateWorkflowTransition(
      request('in_review', 'changes_requested', HUMAN, {
        run: RUN,
        pr: PR,
        reviews: [{ reviewer: { kind: 'human', name: 'rev' }, verdict: 'reject', head_sha: SHA }],
      }),
    );
    expect(valid.allowed).toBe(true);
    expect(valid.to).toBe('in_progress');
  });

  it('refuses merge without an approving review at the exact head or without an allow decision', () => {
    const noReview = evaluateWorkflowTransition(request('in_review', 'merge', DAG, { run: RUN, pr: PR, merge_decision: ALLOW_DECISION }));
    expect(noReview.allowed).toBe(false);
    expect(noReview.guards.find((guard) => guard.id === 'approved_review')?.passed).toBe(false);

    const staleHead = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, {
        run: RUN,
        pr: PR,
        reviews: [{ ...APPROVE, head_sha: OTHER_SHA }],
        merge_decision: ALLOW_DECISION,
      }),
    );
    expect(staleHead.allowed).toBe(false);

    const selfApproval = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, {
        run: RUN,
        pr: PR,
        reviews: [{ reviewer: AGENT, verdict: 'approve', head_sha: SHA }],
        merge_decision: ALLOW_DECISION,
      }),
    );
    expect(selfApproval.allowed).toBe(false);
    expect(selfApproval.guards.find((guard) => guard.id === 'reviewer_independent')?.passed).toBe(false);

    const noDecision = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, { run: RUN, pr: PR, reviews: [APPROVE] }),
    );
    expect(noDecision.allowed).toBe(false);
    expect(noDecision.guards.find((guard) => guard.id === 'merge_decision_allow')?.passed).toBe(false);

    const refused = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, {
        run: RUN,
        pr: PR,
        reviews: [APPROVE],
        merge_decision: { ...ALLOW_DECISION, verdict: 'refuse' },
      }),
    );
    expect(refused.allowed).toBe(false);

    const wrongHeadDecision = evaluateWorkflowTransition(
      request('in_review', 'merge', DAG, {
        run: RUN,
        pr: PR,
        reviews: [APPROVE],
        merge_decision: { ...ALLOW_DECISION, head_sha: OTHER_SHA },
      }),
    );
    expect(wrongHeadDecision.allowed).toBe(false);
  });

  it('lets a human reopen a done or canceled item into in_progress', () => {
    expect(evaluateWorkflowTransition(request('done', 'reopen', HUMAN)).to).toBe('in_progress');
    expect(evaluateWorkflowTransition(request('canceled', 'reopen', HUMAN)).to).toBe('in_progress');
  });
});
