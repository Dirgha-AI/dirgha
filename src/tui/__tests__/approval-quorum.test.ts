/**
 * Interactive TUI approval prompt, quorum-backed path.
 *
 * Covers: the unchanged single-approver keypress default, RFC 8785 JCS
 * digest binding (nested keys, control characters), m-of-n completion only
 * after m distinct verified approvers, partial quorum/timeout, deny/expired/
 * cancelled/unverified fail-closed outcomes, restart persistence through a
 * fresh store/bus, and request failures. The Ink component itself is not
 * mounted here (ink is not installed in every environment); the bus is driven
 * directly through subscribe/resolve.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInkApprovalBus, withQuorumProgress } from '../ink/ink-approval-bus.js';
import { createTuiApprovalBus } from '../approval.js';
import type { ApprovalRequest } from '../ink/components/ApprovalPrompt.js';
import {
  approvalBindingDigest,
  openQuorumApproval,
  type TuiQuorumApprovalsOptions,
  type TuiQuorumProgress,
} from '../approval-quorum.js';
import { LocalApprovalStore } from '../../approvals/store.js';
import { createS2QuorumVerifier } from '../../approvals/quorum.js';
import type {
  ApprovalDecision,
  ApprovalRecord,
  QuorumVerifier,
  RequestApprovalInput,
} from '../../approvals/model.js';
import { createUnifiedApprovalTicket } from '../../safety/approval-contract.js';
import { generateEd25519Keypair } from '../../safety/lokahi-crypto.js';
import { computeActionHash } from '../../safety/lokahi-conformance.js';
import { canonicalizeJcs, sha256Hex } from '../../evidence/canonical.js';

const T0 = new Date('2026-12-19T12:00:00.000Z');
const TOOL = 'run_command';
const ARGS = {
  cmd: 'git push origin main',
  nested: { z: 1, a: [2, { y: 'x', b: 'a\u0000b\n\u001fc' }] },
};
// The digest binds `{ tool, args }`; approver tickets must bind the same payload.
const BINDING_INPUT = { tool: TOOL, args: ARGS };
const QUORUM = { m: 2, n: 3 };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dirgha-tui-quorum-'));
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
      approverPrivateKeyPem:
        keys[approverId === 'steward-a' ? 'a' : approverId === 'steward-b' ? 'b' : 'c']
          .privateKeyPem,
      config: { m: QUORUM.m, n: QUORUM.n, ttlSeconds: 900 },
      now: T0,
    });
  return { trustedApprovers, mint };
}

/** Polls a condition with 1ms steps; no long sleeps, deterministic exit. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('condition was not met in time');
}

/**
 * A waiter that lets test approvers vote while the prompt holds the action,
 * then reports the persisted state. The bus must re-read and verify anyway.
 */
function votingWaiter(
  store: LocalApprovalStore,
  votes: Array<{ decidedBy: string; decision?: 'approve' | 'deny'; ticket?: unknown }>,
  outcomeOverride?: string,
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
        outcome: (outcomeOverride ?? record?.status ?? 'unverified') as never,
        record,
        waitedMs: 0,
      };
    },
  };
}

describe('TUI approval: default single-approver behaviour', () => {
  it('settles on the keypress when no approvals store is configured', async () => {
    const bus = createInkApprovalBus();
    const frames: Array<ApprovalRequest | null> = [];
    bus.subscribe((req) => frames.push(req));

    const pending = bus.request({ id: 'req-1', tool: 'fs_write', summary: 'write a file' });
    expect(frames[0]).toMatchObject({ id: 'req-1', tool: 'fs_write' });
    expect(frames[0]?.approvalMode).toBeUndefined();

    bus.resolve('req-1', 'approve_once');
    await expect(pending).resolves.toBe('approve_once');
    expect(frames.at(-1)).toBeNull();
  });

  it('reports whether the prompt listener is attached', () => {
    const bus = createInkApprovalBus();
    expect(bus.canPrompt()).toBe(false);
    const unsubscribe = bus.subscribe(() => undefined);
    expect(bus.canPrompt()).toBe(true);
    unsubscribe();
    expect(bus.canPrompt()).toBe(false);
  });

  it('still times out to deny', async () => {
    vi.useFakeTimers();
    try {
      const bus = createInkApprovalBus(new Set(), { timeoutMs: 5 });
      const pending = bus.request({ id: 'req-t', tool: 'shell', summary: 'run' });
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toBe('deny');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TUI approval: canonical binding', () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const store = (): LocalApprovalStore =>
    new LocalApprovalStore({
      dir,
      now: () => T0,
      auditWriter: async () => undefined,
    });

  it('binds the exact tool/args with RFC 8785 JCS and the S2 action hash', async () => {
    const opened = await openQuorumApproval(TOOL, ARGS, { store: store(), now: () => T0 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const record = opened.session.record;

    expect(record.action.tool).toBe(TOOL);
    expect(record.action.inputDigest).toBe(
      sha256Hex(canonicalizeJcs({ tool: TOOL, args: ARGS })),
    );
    expect(record.action.inputDigest).toBe(approvalBindingDigest(TOOL, ARGS));
    expect(record.action.s2ActionHash).toBe(computeActionHash(TOOL, BINDING_INPUT));
  });

  it('is stable across nested key order and binds control-character content', async () => {
    const reordered = {
      nested: { a: [2, { b: 'a\u0000b\n\u001fc', y: 'x' }], z: 1 },
      cmd: 'git push origin main',
    };
    const first = await openQuorumApproval(TOOL, ARGS, { store: store(), now: () => T0 });
    const second = await openQuorumApproval(TOOL, reordered, { store: store(), now: () => T0 });
    const other = await openQuorumApproval(
      TOOL,
      { ...ARGS, cmd: 'rm -rf /' },
      { store: store(), now: () => T0 },
    );
    expect(first.ok && second.ok && other.ok).toBe(true);
    if (!first.ok || !second.ok || !other.ok) return;

    expect(first.session.record.action.inputDigest).toBe(
      second.session.record.action.inputDigest,
    );
    expect(first.session.record.action.inputDigest).not.toBe(
      other.session.record.action.inputDigest,
    );
    expect(first.session.record.action.s2ActionHash).not.toBe(
      other.session.record.action.s2ActionHash,
    );
  });
});

describe('TUI approval: quorum-backed prompt', () => {
  let dir: string;
  let store: LocalApprovalStore;
  let verifyQuorum: QuorumVerifier;
  let mint: ReturnType<typeof ring>['mint'];

  const makeStore = (): LocalApprovalStore =>
    new LocalApprovalStore({
      dir,
      now: () => T0,
      auditWriter: async () => undefined,
      quorumVerifier: verifyQuorum,
    });

  const makeBus = (
    approvals: Partial<TuiQuorumApprovalsOptions> = {},
    frames: Array<ApprovalRequest | null> = [],
  ) => {
    const bus = createInkApprovalBus(new Set(), {
      approvals: {
        store,
        quorum: QUORUM,
        verifyQuorum,
        now: () => T0,
        pollIntervalMs: 1,
        ...approvals,
      },
    });
    bus.subscribe((req) => frames.push(req));
    return { bus, frames };
  };

  const request = (id = 'req-1', input: unknown = ARGS) => ({
    id,
    tool: TOOL,
    summary: `${TOOL}: git push`,
    input,
  });

  beforeEach(() => {
    dir = tempDir();
    const keys = ring();
    mint = keys.mint;
    verifyQuorum = createS2QuorumVerifier({ trustedApprovers: keys.trustedApprovers });
    store = makeStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('approves only after 2 distinct verified approvers (2-of-3)', async () => {
    const { bus, frames } = makeBus({
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    await expect(bus.request(request())).resolves.toBe('approve_once');

    const prompt = frames.find((frame) => frame?.approvalMode === 'record');
    expect(prompt?.approvalId).toBeDefined();
    expect(prompt?.quorum).toMatchObject({ required: 2, met: 0 });
    const record = await store.get(prompt!.approvalId!);
    expect(record?.status).toBe('approved');
    expect(record?.votes).toHaveLength(2);
    expect(new Set(record?.votes?.map((vote) => vote.decidedBy)).size).toBe(2);
  });

  it('ignores a local approve keypress: only the persisted record can approve', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiter = {
      async wait(approvalId: string) {
        await gate;
        for (const [index, approver] of ['steward-a', 'steward-b'].entries()) {
          await store.decide(approvalId, {
            decision: 'approve',
            decidedBy: approver,
            idempotencyKey: `late-${index}`,
            ticket: mint(approver as 'steward-a' | 'steward-b'),
            now: T0,
          });
        }
        return {
          approvalId,
          outcome: 'approved' as const,
          record: await store.get(approvalId),
          waitedMs: 0,
        };
      },
    };
    const { bus, frames } = makeBus({ waiter });
    let settled = false;
    const pending = bus.request(request()).then((decision) => {
      settled = true;
      return decision;
    });
    await until(() => frames.some((frame) => frame?.approvalMode === 'record'));

    bus.resolve('req-1', 'approve_once');
    await Promise.resolve();
    expect(settled).toBe(false);

    release();
    await expect(pending).resolves.toBe('approve_once');
  });

  it('settles a deny keypress immediately and records the deny', async () => {
    const { bus, frames } = makeBus({
      // Ignores the abort signal on purpose: the local deny must settle anyway.
      waiter: { wait: () => new Promise<never>(() => {}) },
    });
    const pending = bus.request(request());
    await until(() => frames.some((frame) => frame?.approvalMode === 'record'));
    const approvalId = frames.find((frame) => frame?.approvalMode === 'record')!.approvalId!;

    bus.resolve('req-1', 'deny_once');

    await expect(pending).resolves.toBe('deny_once');
    await until(async () => (await store.get(approvalId))?.status === 'denied');
    expect((await store.get(approvalId))?.status).toBe('denied');
  });

  it('holds a partial quorum and fails closed on timeout', async () => {
    const { bus, frames } = makeBus({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', ticket: mint('steward-a') }], 'timeout'),
      timeoutMs: 50,
    });

    await expect(bus.request(request())).resolves.toBe('deny');
    const approvalId = frames.find((frame) => frame?.approvalMode === 'record')!.approvalId!;
    const record = await store.get(approvalId);
    expect(record?.status).toBe('pending');
    expect(record?.votes).toHaveLength(1);
  });

  it('does not count the same approver twice', async () => {
    const { bus } = makeBus({
      waiter: votingWaiter(
        store,
        [
          { decidedBy: 'steward-a', ticket: mint('steward-a') },
          { decidedBy: 'steward-a', ticket: mint('steward-a') },
        ],
        'timeout',
      ),
      timeoutMs: 50,
    });

    await expect(bus.request(request())).resolves.toBe('deny');
  });

  it('fails closed on a deny vote (deny wins)', async () => {
    const { bus } = makeBus({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', decision: 'deny' }]),
    });

    await expect(bus.request(request())).resolves.toBe('deny');
  });

  it('fails closed when the record expires', async () => {
    let clock = T0;
    const now = (): Date => clock;
    const expiringStore = new LocalApprovalStore({
      dir,
      now,
      auditWriter: async () => undefined,
      quorumVerifier: verifyQuorum,
    });
    const frames: Array<ApprovalRequest | null> = [];
    const { bus } = makeBus(
      {
        store: expiringStore,
        now,
        timeoutMs: 60_000,
      },
      frames,
    );
    const pending = bus.request(request());
    await until(() => frames.some((frame) => frame?.approvalMode === 'record'));
    clock = new Date(T0.getTime() + 2 * 3600_000);
    await expect(pending).resolves.toBe('deny');
  });

  it('fails closed when the record is cancelled', async () => {
    const waiter = {
      async wait(approvalId: string) {
        await store.cancel(approvalId, {
          cancelledBy: 'steward-a',
          reason: 'withdrawn',
          idempotencyKey: 'cancel-1',
          now: T0,
        });
        return {
          approvalId,
          outcome: 'cancelled' as const,
          record: await store.get(approvalId),
          waitedMs: 0,
        };
      },
    };
    const { bus } = makeBus({ waiter });

    await expect(bus.request(request())).resolves.toBe('deny');
  });

  it('fails closed when the quorum cannot be verified', async () => {
    const rejecting: QuorumVerifier = async () => ({
      approved: false,
      reason: 'ticket_signature_invalid',
      quorumRequired: 2,
      quorumMet: 0,
      approvers: [],
    });
    const { bus } = makeBus({
      verifyQuorum: rejecting,
      waiter: votingWaiter(store, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });

    const decision = await bus.request(request());
    expect(decision).toBe('deny');
  });

  it('fails closed when no quorum verifier is configured', async () => {
    const { bus } = makeBus({ verifyQuorum: undefined });

    await expect(bus.request(request())).resolves.toBe('deny');
  });

  it('fails closed when the tool input is unavailable', async () => {
    const { bus } = makeBus();
    await expect(
      bus.request({ id: 'req-1', tool: TOOL, summary: 'no input' }),
    ).resolves.toBe('deny');
  });

  it('fails closed when the approval request fails', async () => {
    const failingStore = {
      request: async (): Promise<never> => {
        throw new Error('disk full');
      },
      get: async () => null,
    };
    const { bus } = makeBus({ store: failingStore, quorum: null, verifyQuorum: undefined });

    await expect(bus.request(request())).resolves.toBe('deny');
  });

  it('refuses to resume a record bound to different args', async () => {
    const opened = await openQuorumApproval(TOOL, ARGS, {
      store,
      quorum: QUORUM,
      verifyQuorum,
      now: () => T0,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const { bus } = makeBus({ approvalId: opened.session.approvalId });

    await expect(
      bus.request(request('req-2', { cmd: 'different args' })),
    ).resolves.toBe('deny');
  });

  it('reads votes persisted before a restart (fresh store and bus)', async () => {
    const first = makeBus({
      waiter: votingWaiter(store, [{ decidedBy: 'steward-a', ticket: mint('steward-a') }], 'timeout'),
      timeoutMs: 50,
    });
    await expect(first.bus.request(request())).resolves.toBe('deny');
    const approvalId = first.frames.find((frame) => frame?.approvalMode === 'record')!.approvalId!;
    expect((await store.get(approvalId))?.votes).toHaveLength(1);

    // Restart: a brand-new store and bus over the same directory, reattached
    // to the existing record; the second approver completes the quorum.
    const restartedStore = makeStore();
    const restartedFrames: Array<ApprovalRequest | null> = [];
    const restarted = makeBus(
      {
        store: restartedStore,
        approvalId,
        waiter: votingWaiter(restartedStore, [
          { decidedBy: 'steward-b', ticket: mint('steward-b') },
        ]),
      },
      restartedFrames,
    );

    await expect(
      restarted.bus.request(request('req-2')),
    ).resolves.toBe('approve_once');

    const persisted = await restartedStore.get(approvalId);
    expect(persisted?.status).toBe('approved');
    expect(persisted?.votes).toHaveLength(2);
    // Reattached, not re-requested: the store still holds one record.
    expect(await restartedStore.list()).toHaveLength(1);
  });

  it('legacy readline bus also settles from the persisted record', async () => {
    const input = new PassThrough();
    const stdinSpy = vi
      .spyOn(process, 'stdin', 'get')
      .mockReturnValue(input as unknown as NodeJS.ReadStream);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const bus = createTuiApprovalBus(new Set(), {
        approvals: {
          store,
          quorum: QUORUM,
          verifyQuorum,
          now: () => T0,
          waiter: votingWaiter(store, [
            { decidedBy: 'steward-a', ticket: mint('steward-a') },
            { decidedBy: 'steward-b', ticket: mint('steward-b') },
          ]),
        },
      });
      await expect(
        bus.request({ id: 'legacy-1', tool: TOOL, summary: 'run', input: ARGS }),
      ).resolves.toBe('approve_once');
    } finally {
      stdinSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });

  it('legacy readline bus cannot approve locally either', async () => {
    const input = new PassThrough();
    const stdinSpy = vi
      .spyOn(process, 'stdin', 'get')
      .mockReturnValue(input as unknown as NodeJS.ReadStream);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const bus = createTuiApprovalBus(new Set(), {
        approvals: {
          store,
          quorum: QUORUM,
          verifyQuorum,
          now: () => T0,
          waiter: { wait: () => new Promise<never>(() => {}) },
        },
      });
      const pending = bus.request({
        id: 'legacy-2',
        tool: TOOL,
        summary: 'run',
        input: ARGS,
      });
      input.end('n\n');
      await expect(pending).resolves.toBe('deny_once');
    } finally {
      stdinSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });
});

// ── Live quorum progress (display only) ──────────────────────────────────────

function voteFor(approver: string): ApprovalDecision {
  return {
    outcome: 'approve',
    decidedBy: approver,
    decidedAt: T0.toISOString(),
    reason: null,
    idempotencyKey: `progress-${approver}`,
    stepUp: null,
    signature: null,
  };
}

/** A store whose record can be mutated between polls, with an injectable read failure. */
function controllableStore(real: LocalApprovalStore) {
  const state: {
    record: ApprovalRecord | null;
    failNextRead: boolean;
    reads: number;
  } = { record: null, failNextRead: false, reads: 0 };
  const store = {
    async request(input: RequestApprovalInput): Promise<ApprovalRecord> {
      const record = await real.request(input);
      state.record = record;
      return record;
    },
    async get(id: string): Promise<ApprovalRecord | null> {
      state.reads += 1;
      if (state.failNextRead) {
        state.failNextRead = false;
        throw new Error('transient store read failure');
      }
      if (!state.record || state.record.id !== id) return null;
      return structuredClone(state.record);
    },
  };
  return { store, state };
}

describe('TUI approval: live quorum progress', () => {
  let dir: string;
  let real: LocalApprovalStore;
  let verifyQuorum: QuorumVerifier;
  let mint: ReturnType<typeof ring>['mint'];

  const neverWaiter = { wait: () => new Promise<never>(() => {}) };

  const open = async (
    waiter: { wait: (id: string) => Promise<never> } | ReturnType<typeof votingWaiter> = neverWaiter,
  ) => {
    const { store, state } = controllableStore(real);
    const opened = await openQuorumApproval(TOOL, ARGS, {
      store,
      quorum: QUORUM,
      verifyQuorum,
      now: () => T0,
      progressIntervalMs: 10,
      waiter,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.outcome.reason);
    return { session: opened.session, state };
  };

  const addVote = (
    state: { record: ApprovalRecord | null },
    approver: string,
  ): void => {
    if (!state.record) throw new Error('no record');
    state.record = {
      ...state.record,
      votes: [...(state.record.votes ?? []), voteFor(approver)],
    };
  };

  beforeEach(() => {
    dir = tempDir();
    const keys = ring();
    mint = keys.mint;
    verifyQuorum = createS2QuorumVerifier({ trustedApprovers: keys.trustedApprovers });
    real = new LocalApprovalStore({
      dir,
      now: () => T0,
      auditWriter: async () => undefined,
      quorumVerifier: verifyQuorum,
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('publishes updated quorum counts while approvers vote', async () => {
    const { session, state } = await open();
    const seen: TuiQuorumProgress[] = [];
    const unsubscribe = session.subscribe((progress) => seen.push(progress));
    try {
      expect(seen[0]).toMatchObject({
        status: 'pending',
        quorum: { required: 2, met: 0, approvers: [] },
      });

      addVote(state, 'steward-a');
      await until(() => seen.some((p) => p.quorum?.met === 1));
      addVote(state, 'steward-b');
      await until(() => seen.some((p) => p.quorum?.met === 2));

      expect(seen.at(-1)?.quorum?.approvers).toEqual(['steward-a', 'steward-b']);
      expect(seen.at(-1)?.approvalId).toBe(session.approvalId);
    } finally {
      unsubscribe();
      session.abort();
    }
  });

  it('stops observing after the wait settles', async () => {
    const { session, state } = await open({
      async wait(approvalId: string) {
        return {
          approvalId,
          outcome: 'timeout' as never,
          record: state.record,
          waitedMs: 0,
        };
      },
    });
    const seen: TuiQuorumProgress[] = [];
    session.subscribe((progress) => seen.push(progress));

    await expect(session.wait()).resolves.toMatchObject({ allowed: false, status: 'timeout' });
    const settledCount = seen.length;
    addVote(state, 'steward-a');
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(seen.length).toBe(settledCount);
  });

  it('stops observing on deny and never throws out of a listener', async () => {
    const { session, state } = await open();
    const seen: TuiQuorumProgress[] = [];
    session.subscribe((progress) => seen.push(progress));

    await session.deny('operator denied at the prompt');
    const deniedCount = seen.length;
    addVote(state, 'steward-a');
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(seen.length).toBe(deniedCount);
  });

  it('survives a transient store.get failure and a throwing listener', async () => {
    const { session, state } = await open();
    const seen: TuiQuorumProgress[] = [];
    let renderThrew = false;
    session.subscribe(() => {
      if (renderThrew) return;
      renderThrew = true;
      throw new Error('render callback failed');
    });
    session.subscribe((progress) => seen.push(progress));

    state.failNextRead = true;
    addVote(state, 'steward-a');
    await until(() => seen.some((p) => p.quorum?.met === 1));
    expect(renderThrew).toBe(true);
    session.abort();
  });

  it('does not change allow or deny outcomes', async () => {
    const allowed = await openQuorumApproval(TOOL, ARGS, {
      store: real,
      quorum: QUORUM,
      verifyQuorum,
      now: () => T0,
      progressIntervalMs: 10,
      waiter: votingWaiter(real, [
        { decidedBy: 'steward-a', ticket: mint('steward-a') },
        { decidedBy: 'steward-b', ticket: mint('steward-b') },
      ]),
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    const allowedProgress: TuiQuorumProgress[] = [];
    allowed.session.subscribe((progress) => allowedProgress.push(progress));
    await expect(allowed.session.wait()).resolves.toMatchObject({
      allowed: true,
      status: 'approved',
    });
    expect(allowedProgress.length).toBeGreaterThan(0);

    const denied = await openQuorumApproval(TOOL, ARGS, {
      store: real,
      quorum: QUORUM,
      verifyQuorum,
      now: () => T0,
      progressIntervalMs: 10,
      waiter: votingWaiter(
        real,
        [{ decidedBy: 'steward-a', ticket: mint('steward-a') }],
        'timeout',
      ),
    });
    expect(denied.ok).toBe(true);
    if (!denied.ok) return;
    denied.session.subscribe(() => undefined);
    await expect(denied.session.wait()).resolves.toMatchObject({
      allowed: false,
      status: 'timeout',
    });
  });
});

describe('TUI approval: quorum progress request transform', () => {
  const opening: ApprovalRequest = {
    id: 'req-p',
    tool: TOOL,
    summary: 'summary',
    approvalId: 'approval-p',
    approvalMode: 'record',
    quorum: { required: 2, met: 0, approvers: [] },
  };

  it('replaces only the quorum snapshot and leaves the request intact', () => {
    const next = withQuorumProgress(opening, {
      approvalId: 'approval-p',
      status: 'pending',
      quorum: { required: 2, met: 1, approvers: ['steward-a'] },
    });
    expect(next).toMatchObject({
      id: 'req-p',
      tool: TOOL,
      approvalId: 'approval-p',
      approvalMode: 'record',
      quorum: { required: 2, met: 1, approvers: ['steward-a'] },
    });
    // The opening snapshot is immutable input.
    expect(opening.quorum).toMatchObject({ met: 0, approvers: [] });
  });

  it('drops the quorum block when the record carries none', () => {
    const next = withQuorumProgress(opening, {
      approvalId: 'approval-p',
      status: 'denied',
      quorum: null,
    });
    expect(next.quorum).toBeUndefined();
    expect(next.approvalMode).toBe('record');
  });
});
