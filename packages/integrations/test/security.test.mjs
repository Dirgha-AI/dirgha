import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyChain } from '../src/audit.mjs';
import { signApproval } from '../src/approvals.mjs';
import { resolveBindHost } from '../src/server.mjs';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

const APPROVAL_KEY = 'test-approval-key-not-a-real-secret';
const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');

function makeClock() {
  const clock = { ms: BASE_MS, now: () => new Date(clock.ms), iso: () => new Date(clock.ms).toISOString() };
  return clock;
}

async function stripeConn(gateway, mandate, extra = {}) {
  return gateway.createConnection({
    providerId: 'stripe', label: 'live',
    credential: { kind: 'bearer', secret: 'sk_test_123' },
    mandate, ...extra,
  });
}

function spend(connId, extra = {}) {
  return {
    providerId: 'stripe', toolId: 'payment_links.create', connectionId: connId,
    amount: 60, approved: true, agentId: 'agent-1',
    args: { body: { line_items: [{ price: 'price_1', quantity: 1 }] } },
    ...extra,
  };
}

function sign(clock, connId, amount = 60) {
  return signApproval({
    approverId: 'human-1', agentId: 'agent-1', providerId: 'stripe', toolId: 'payment_links.create',
    connectionId: connId, amount, timestamp: clock.iso(),
  }, APPROVAL_KEY);
}

describe('SEC-GAP-1 amount binding (param vs forwarded payload)', () => {
  test('low execute amount shadowing a high payload amount is denied AMOUNT_MISMATCH', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 100000 });

    await assert.rejects(
      gateway.executeTool(spend(conn.id, {
        amount: 1,
        args: { body: { amount: 500000, line_items: [{ price: 'price_1', quantity: 1 }] } },
      })),
      (err) => err.code === 'AMOUNT_MISMATCH' && /does not match payload amount 500000/.test(err.message),
    );
    assert.equal(calls.length, 0, 'split-amount spend must never reach upstream');
    assert.equal((await store.listAudit()).at(-1).reason, 'AMOUNT_MISMATCH');
  });

  test('payload amount is the policy amount when no execute amount is given', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 100 });

    await assert.rejects(
      gateway.executeTool({
        providerId: 'stripe', toolId: 'payment_links.create', connectionId: conn.id,
        approved: true, agentId: 'agent-1',
        args: { body: { amount: 250, line_items: [{ price: 'price_1', quantity: 1 }] } },
      }),
      (err) => err.code === 'SPEND_LIMIT',
    );
    assert.equal(calls.length, 0);

    const ok = await gateway.executeTool({
      providerId: 'stripe', toolId: 'payment_links.create', connectionId: conn.id,
      approved: true, agentId: 'agent-1',
      args: { body: { amount_usd: 40, line_items: [{ price: 'price_1', quantity: 1 }] } },
    });
    assert.equal(ok.ok, true);
    const settlement = (await store.listAudit()).find((e) => e.decision === 'settlement');
    assert.equal(settlement.amount, 40);
  });

  test('matching param and payload amounts execute normally', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000 });

    const ok = await gateway.executeTool(spend(conn.id, {
      amount: 60,
      args: { body: { amount: 60, line_items: [{ price: 'price_1', quantity: 1 }] } },
    }));
    assert.equal(ok.ok, true);
  });
});

describe('SEC-GAP-1 agentId must be explicit', () => {
  test('omitted agentId with a valid approval is denied AGENT_ID_REQUIRED (no fallback to the record)', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, fourEyesThreshold: 50 });

    const approval = sign(clock, conn.id);
    const call = spend(conn.id, { approved: false, approval });
    delete call.agentId;
    await assert.rejects(
      gateway.executeTool(call),
      (err) => err.code === 'AGENT_ID_REQUIRED',
    );
    assert.equal(calls.length, 0);
    const entry = (await store.listAudit()).at(-1);
    assert.equal(entry.reason, 'AGENT_ID_REQUIRED');
    assert.equal(entry.agentId, null);
    assert.equal(entry.approverId, 'human-1');
  });

  test('omitted agentId below the threshold is also denied when an approval key is configured', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, fourEyesThreshold: 50 });

    const call = spend(conn.id, { amount: 40 });
    delete call.agentId;
    await assert.rejects(gateway.executeTool(call), (err) => err.code === 'AGENT_ID_REQUIRED');
    assert.equal(calls.length, 0);
  });
});

describe('SEC-GAP-1 single-use approvals (jti registry)', () => {
  test('second presentation of the same approval is denied APPROVAL_REPLAYED', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 1000, fourEyesThreshold: 50 });

    const approval = sign(clock, conn.id);
    assert.equal(typeof approval.jti, 'string');
    const first = await gateway.executeTool(spend(conn.id, { approved: false, approval }));
    assert.equal(first.ok, true);
    assert.equal(await store.hasUsedApproval(approval.jti), true);

    await assert.rejects(
      gateway.executeTool(spend(conn.id, { approved: false, approval })),
      (err) => err.code === 'APPROVAL_REPLAYED',
    );
    assert.equal(calls.length, 1, 'replayed approval must not reach upstream again');
    assert.equal((await store.listAudit()).at(-1).reason, 'APPROVAL_REPLAYED');
  });

  test('approval record without a jti is invalid on the four-eyes path', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, fourEyesThreshold: 50 });

    const approval = sign(clock, conn.id);
    delete approval.jti;
    await assert.rejects(
      gateway.executeTool(spend(conn.id, { approved: false, approval })),
      (err) => err.code === 'APPROVAL_INVALID' && /jti/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });
});

describe('SEC-GAP-1 empty allow-list fails closed', () => {
  test('allowedTools: [] denies spend but still permits reads; null stays unrestricted', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl);
    const stripe = await stripeConn(gateway, { maxSingleAmount: 1000 }, { allowedTools: [] });
    const github = await gateway.createConnection({
      providerId: 'github', label: 'gh',
      credential: { kind: 'bearer', secret: 'tok' },
      allowedTools: [],
    });

    await assert.rejects(
      gateway.executeTool(spend(stripe.id)),
      (err) => err.code === 'TOOL_NOT_ALLOWED',
    );
    assert.equal(calls.length, 0);

    const read = await gateway.executeTool({
      providerId: 'github', toolId: 'repos.list_mine', connectionId: github.id, args: { query: { per_page: 1 } },
    });
    assert.equal(read.ok, true);
  });

  test('non-array allowedTools is rejected at connect time', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl);
    await assert.rejects(
      stripeConn(gateway, { maxSingleAmount: 100 }, { allowedTools: 'payment_links.create' }),
      (err) => err.code === 'VALIDATION',
    );
  });
});

describe('SEC-GAP-1 pre-commit audit', () => {
  test('upstream throw leaves intent + failure entries and no settlement', async () => {
    const { fetchImpl, calls } = mockFetch(async () => { throw new Error('socket hangup'); });
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000 });

    await assert.rejects(
      gateway.executeTool(spend(conn.id)),
      (err) => err.code === 'UPSTREAM_ERROR',
    );
    assert.equal(calls.length, 1);

    const audit = await store.listAudit();
    assert.equal(audit.length, 2);
    assert.equal(audit[0].decision, 'allow');
    assert.equal(audit[0].reason, 'SPEND_APPROVED');
    assert.equal(audit[0].status, null);
    assert.equal(audit[0].amount, 60);
    assert.equal(audit[1].decision, 'failure');
    assert.equal(audit[1].reason, 'NETWORK_ERROR');
    assert.equal(audit[1].prevHash, audit[0].hash);
    assert.deepEqual(await gateway.listSettlements(), []);
    assert.equal(verifyChain(audit).valid, true);
  });
});

describe('SEC-GAP-1 bind address', () => {
  test('defaults to loopback unless HOST is explicitly set', () => {
    assert.equal(resolveBindHost({}), '127.0.0.1');
    assert.equal(resolveBindHost({ HOST: '' }), '127.0.0.1');
    assert.equal(resolveBindHost({ HOST: '0.0.0.0' }), '0.0.0.0');
    assert.equal(resolveBindHost({ HOST: '192.168.1.20' }), '192.168.1.20');
  });
});
