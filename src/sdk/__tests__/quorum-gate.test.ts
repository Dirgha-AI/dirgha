/**
 * SDK gate quorum path and canonical digest.
 *
 * Covers: RFC 8785 JCS digest stability (nested keys, control characters),
 * the unchanged single-approver boolean callback, m-of-n completing only after
 * m distinct verified approvers, timeout/deny/unverified fail-closed outcomes,
 * restart persistence through a fresh store/gate instance, and tampered
 * records/votes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirghaGate } from '../gate.js';
import type { GateApprovalsOptions } from '../types.js';
import { LocalApprovalStore } from '../../approvals/store.js';
import {
  buildApprovalRecord,
  type ApprovalRecord,
  type QuorumVerifier,
} from '../../approvals/model.js';
import type { ApprovalWaitOutcome } from '../../approvals/wait.js';
import { createS2QuorumVerifier } from '../../approvals/quorum.js';
import { createUnifiedApprovalTicket } from '../../safety/approval-contract.js';
import { generateEd25519Keypair } from '../../safety/lokahi-crypto.js';
import { canonicalizeJcs, sha256Hex } from '../../evidence/canonical.js';

const T0 = new Date('2026-12-19T12:00:00.000Z');
const TOOL = 'run_command';
const ARGS = { cmd: 'git push origin main' };
// The gate digests `{ tool, args }`; tickets must bind the same payload.
const BINDING_INPUT = { tool: TOOL, args: ARGS };
const QUORUM = { m: 2, n: 3 };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dirgha-sdk-quorum-'));
}

function ring() {
  const keys = {
    a: generateEd25519Keypair(),
    b: generateEd25519Keypair(),
    c: generateEd25519Keypair(),
  };
  const trustedApprovers = [
    { approverId: 'steward-a', publicKeyPem: keys.a.publicKeyPem },
    { approverId: 'steward-b', publicKeyPem: keys.b.publicKeyPem },
    { approverId: 'steward-c', publicKeyPem: keys.c.publicKeyPem },
  ];
  const mint = (approverId: 'steward-a' | 'steward-b' | 'steward-c') =>
    createUnifiedApprovalTicket({
      tool: TOOL,
      input: BINDING_INPUT,
      approverId,
      approverPrivateKeyPem: keys[approverId === 'steward-a' ? 'a' : approverId === 'steward-b' ? 'b' : 'c']
        .privateKeyPem,
      config: { m: QUORUM.m, n: QUORUM.n, ttlSeconds: 900 },
      now: T0,
    });
  return { trustedApprovers, mint };
}

/**
 * A waiter that lets test approvers act while the gate holds the action, then
 * reports the persisted state. It deliberately returns the record it read;
 * the gate must re-read and verify independently anyway.
 */
function votingWaiter(
  store: LocalApprovalStore,
  votes: Array<{ decidedBy: string; decision?: 'approve' | 'deny'; ticket?: unknown }>,
  outcomeOverride?: ApprovalWaitOutcome,
) {
  return {
    async wait(approvalId: string) {
      for (const [index, vote] of votes.entries()) {
        await store.decide(approvalId, {
          decision: vote.decision ?? 'approve',
          decidedBy: vote.decidedBy,
          idempotencyKey: `${vote.decidedBy}-${index}`,
          ...(vote.ticket ? { ticket: vote.ticket as never } : {}),
          now: T0,
        });
      }
      const record = await store.get(approvalId);
      return {
        approvalId,
        outcome: outcomeOverride ?? (record?.status ?? 'unverified'),
        record,
        waitedMs: 0,
      };
    },
  };
}

describe('Dirgha SDK: canonical action digest', () => {
  it('is stable across nested key insertion order', () => {
    const gate = new DirghaGate({ mode: 'strict' });
    const a = gate.computeActionDigest('tool', {
      b: 1,
      a: { z: 2, y: [1, { q: 'x', p: 2 }] },
    });
    const b = gate.computeActionDigest('tool', {
      a: { y: [1, { p: 2, q: 'x' }], z: 2 },
      b: 1,
    });

    expect(a).toBe(b);
    expect(a).toBe(
      sha256Hex(canonicalizeJcs({ tool: 'tool', args: { a: { y: [1, { p: 2, q: 'x' }], z: 2 }, b: 1 } })),
    );
  });

  it('matches RFC 8785 JCS for control characters and unicode', () => {
    const gate = new DirghaGate({ mode: 'strict' });
    const args = { text: 'a\u0000b\n\u001fc', emoji: '🛡️', quote: '"\\' };
    expect(gate.computeActionDigest('tool', args)).toBe(
      sha256Hex(canonicalizeJcs({ tool: 'tool', args })),
    );
  });

  it('binds the tool and arguments, not just one of them', () => {
    const gate = new DirghaGate({ mode: 'strict' });
    expect(gate.computeActionDigest('a', { x: 1 })).not.toBe(gate.computeActionDigest('b', { x: 1 }));
    expect(gate.computeActionDigest('a', { x: 1 })).not.toBe(gate.computeActionDigest('a', { x: 2 }));
  });
});

describe('Dirgha SDK: single-approver boolean callback (unchanged)', () => {
  it('allows an irreversible action when the callback consents', async () => {
    const onApproval = vi.fn().mockResolvedValue(true);
    const gate = new DirghaGate({ mode: 'strict', onApprovalRequest: onApproval });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(onApproval).toHaveBeenCalledOnce();
    expect(decision.allowed).toBe(true);
    expect(decision.approvalStatus).toBe('approved');
    expect(decision.approvalId).toBeUndefined();
  });

  it('escalates when the callback declines', async () => {
    const gate = new DirghaGate({
      mode: 'strict',
      onApprovalRequest: vi.fn().mockResolvedValue(false),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.verdict).toBe('ESCALATE');
    expect(decision.approvalStatus).toBe('pending');
  });
});

describe('Dirgha SDK: quorum-backed approval', () => {
  let dir: string;
  let store: LocalApprovalStore;
  let trustedApprovers: ReturnType<typeof ring>['trustedApprovers'];
  let mint: ReturnType<typeof ring>['mint'];
  let verifyQuorum: QuorumVerifier;

  const makeStore = (): LocalApprovalStore =>
    new LocalApprovalStore({
      dir,
      now: () => T0,
      auditWriter: async () => undefined,
      quorumVerifier: verifyQuorum,
    });

  const makeGate = (approvals: Partial<GateApprovalsOptions> = {}): DirghaGate =>
    new DirghaGate({
      mode: 'strict',
      approvals: {
        store,
        quorum: QUORUM,
        verifyQuorum,
        now: () => T0,
        timeoutMs: 50,
        pollIntervalMs: 1,
        ...approvals,
      },
    });

  beforeEach(() => {
    dir = tempDir();
    const keys = ring();
    trustedApprovers = keys.trustedApprovers;
    mint = keys.mint;
    verifyQuorum = createS2QuorumVerifier({ trustedApprovers });
    store = makeStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows only after m distinct verified approvers (2-of-3)', async () => {
    const gate = makeGate({
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(true);
    expect(decision.approvalStatus).toBe('approved');
    expect(decision.quorum).toMatchObject({ required: 2, met: 2 });
    expect(decision.approvalId).toBeDefined();

    const record = await store.get(decision.approvalId!);
    expect(record?.action.inputDigest).toBe(gate.computeActionDigest(TOOL, ARGS));
    expect(record?.status).toBe('approved');
  });

  it('holds the action while a partial quorum is pending', async () => {
    const gate = makeGate({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', ticket: mint('steward-a') }]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('pending');
    expect(decision.quorum).toMatchObject({ required: 2, met: 1 });
  });

  it('fails closed on a timeout, recording the exact status', async () => {
    const gate = makeGate({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', ticket: mint('steward-a') }], 'timeout'),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.verdict).toBe('ESCALATE');
    expect(decision.approvalStatus).toBe('timeout');
    expect(decision.reason).toContain('timeout');
  });

  it('fails closed on a deny vote (deny wins)', async () => {
    const gate = makeGate({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', decision: 'deny' }]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('denied');
  });

  it('fails closed when the quorum verifier rejects the votes', async () => {
    const rejecting: QuorumVerifier = async () => ({
      approved: false,
      reason: 'ticket_signature_invalid',
      quorumRequired: 2,
      quorumMet: 0,
      approvers: [],
    });
    // Read through the rejecting verifier after the store collected real votes.
    const gate = makeGate({
      verifyQuorum: rejecting,
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('unverified');
    expect(decision.reason).toContain('ticket_signature_invalid');
  });

  it('fails closed when no quorum verifier is configured', async () => {
    const gate = makeGate({
      verifyQuorum: undefined,
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('unverified');
  });

  it('never treats the boolean callback as proof when a store is configured', async () => {
    const onApproval = vi.fn().mockResolvedValue(true);
    const gate = new DirghaGate({
      mode: 'strict',
      onApprovalRequest: onApproval,
      approvals: {
        store,
        quorum: QUORUM,
        verifyQuorum,
        now: () => T0,
        waiter: votingWaiter(store, [{ decidedBy: 'steward-a', decision: 'deny' }]),
      },
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(onApproval).not.toHaveBeenCalled();
    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('denied');
  });

  it('fails closed when a persisted record is bound to a different digest', async () => {
    const forged: ApprovalRecord = {
      ...buildApprovalRecord(
        {
          workspaceId: 'sdk',
          kind: 'tool_action',
          requester: { id: 'dirgha-sdk-gate', kind: 'agent' },
          action: { tool: TOOL, action: 'invoke', target: TOOL, input: { tool: TOOL, args: { cmd: 'other' } } },
          resource: { summary: 'forged' },
          quorum: QUORUM,
          now: T0,
        },
        T0,
      ),
      status: 'approved',
    };
    const forgedStore = {
      request: async () => forged,
      get: async () => forged,
    };
    const gate = makeGate({ store: forgedStore, waiter: { wait: async (id) => ({ approvalId: id, outcome: 'approved', record: forged, waitedMs: 0 }) } });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('unverified');
    expect(decision.reason).toContain('digest');
  });

  it('fails closed when a tampered vote no longer verifies', async () => {
    const tamperingStore = {
      request: (input: Parameters<LocalApprovalStore['request']>[0]) => store.request(input),
      get: async (id: string) => {
        const record = await store.get(id);
        if (!record) return null;
        return {
          ...record,
          votes: (record.votes ?? []).map((vote) => ({
            ...vote,
            ...(vote.ticket ? { ticket: { ...vote.ticket, signature: '00' } } : {}),
          })),
        };
      },
    };
    const gate = makeGate({
      store: tamperingStore,
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    const decision = await gate.evaluate(TOOL, ARGS);

    expect(decision.allowed).toBe(false);
    expect(decision.approvalStatus).toBe('unverified');
  });

  it('reads votes persisted before a fresh store/gate instance (restart)', async () => {
    const firstGate = makeGate({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', ticket: mint('steward-a') }], 'timeout'),
    });
    const first = await firstGate.evaluate(TOOL, ARGS);
    expect(first.allowed).toBe(false);
    expect(first.approvalStatus).toBe('timeout');
    const approvalId = first.approvalId!;

    // Simulate a restart: a brand-new store and gate over the same directory.
    const restartedStore = makeStore();
    const restartedGate = new DirghaGate({
      mode: 'strict',
      approvals: {
        store: restartedStore,
        quorum: QUORUM,
        verifyQuorum,
        now: () => T0,
        approvalId,
        waiter: votingWaiter(restartedStore, [{ decidedBy: 'steward-b', ticket: mint('steward-b') }]),
      },
    });

    const second = await restartedGate.evaluate(TOOL, ARGS);

    expect(second.allowed).toBe(true);
    expect(second.approvalId).toBe(approvalId);
    expect(second.quorum).toMatchObject({ met: 2 });
    const persisted = await restartedStore.get(approvalId);
    expect(persisted?.votes).toHaveLength(2);
    expect(persisted?.status).toBe('approved');
  });
});
