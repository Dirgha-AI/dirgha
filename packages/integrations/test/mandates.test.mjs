import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyChain } from '../src/audit.mjs';
import { signApproval, DEFAULT_APPROVAL_TTL_SECONDS } from '../src/approvals.mjs';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

const APPROVAL_KEY = 'test-approval-key-not-a-real-secret';
const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');

function makeClock(startMs = BASE_MS) {
  const clock = {
    ms: startMs,
    now: () => new Date(clock.ms),
    iso: () => new Date(clock.ms).toISOString(),
    advance: (deltaMs) => { clock.ms += deltaMs; },
  };
  return clock;
}

async function stripeConn(gateway, mandate) {
  return gateway.createConnection({
    providerId: 'stripe', label: 'live',
    credential: { kind: 'bearer', secret: 'sk_test_123' },
    mandate,
  });
}

function spendArgs(connId, amount, extra = {}) {
  return {
    providerId: 'stripe', toolId: 'payment_links.create', connectionId: connId,
    amount, args: { body: { line_items: [{ price: 'price_1', quantity: 1 }] } },
    ...extra,
  };
}

function sign(clock, connId, { approverId = 'human-1', agentId = 'agent-1', amount = 60, timestamp } = {}) {
  return signApproval({
    approverId, agentId, providerId: 'stripe', toolId: 'payment_links.create',
    connectionId: connId, amount, timestamp: timestamp ?? clock.iso(),
  }, APPROVAL_KEY);
}

describe('cumulative mandate budgets (T-317)', () => {
  test('daily window denies a second spend that crosses the cap even though each single amount is under the cap', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 100, currency: 'USD' });

    const ok = await gateway.executeTool(spendArgs(conn.id, 60, { approved: true }));
    assert.equal(ok.ok, true);

    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 60, { approved: true })),
      (err) => err.code === 'SPEND_LIMIT_WINDOW_DAILY'
        && /used 60 \+ amount 60 exceeds cap 100/.test(err.message)
        && /window resets at 2026-06-02T12:00:00\.000Z/.test(err.message),
    );
    assert.equal(calls.length, 1, 'denied spend must not reach upstream');
    const audit = await store.listAudit();
    assert.equal(audit.at(-1).decision, 'deny');
    assert.equal(audit.at(-1).reason, 'SPEND_LIMIT_WINDOW_DAILY');
    assert.equal(audit.at(-1).amount, 60);
    assert.equal(verifyChain(audit).valid, true);
  });

  test('monthly window denies independently of the daily cap', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 1000, maxMonthlyAmount: 150 });

    assert.equal((await gateway.executeTool(spendArgs(conn.id, 80, { approved: true }))).ok, true);
    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 80, { approved: true })),
      (err) => err.code === 'SPEND_LIMIT_WINDOW_MONTHLY' && /cap 150/.test(err.message),
    );
  });

  test('window usage survives restart: a fresh store over the same file still enforces the cap', async () => {
    const clock = makeClock();
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-mandates-test-'));
    const file = join(dir, 'store.json');
    const first = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const gw1 = await makeGateway(first.fetchImpl, { now: clock.now, file });
    const conn = await stripeConn(gw1.gateway, { maxSingleAmount: 1000, maxDailyAmount: 100 });
    assert.equal((await gw1.gateway.executeTool(spendArgs(conn.id, 70, { approved: true }))).ok, true);

    // Simulate restart: brand-new store + gateway reading the same file.
    const second = mockFetch(async () => jsonResponse(200, { id: 'plink_2' }));
    const gw2 = await makeGateway(second.fetchImpl, { now: clock.now, file });
    await assert.rejects(
      gw2.gateway.executeTool(spendArgs(conn.id, 40, { approved: true })),
      (err) => err.code === 'SPEND_LIMIT_WINDOW_DAILY' && /used 70/.test(err.message),
    );
    assert.equal(second.calls.length, 0);
    assert.equal(verifyChain(await gw2.store.listAudit()).valid, true);
  });

  test('rolling window frees budget as old spends age out', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 100 });

    assert.equal((await gateway.executeTool(spendArgs(conn.id, 90, { approved: true }))).ok, true);
    clock.advance(25 * 60 * 60 * 1000); // past the trailing 24h window
    assert.equal((await gateway.executeTool(spendArgs(conn.id, 90, { approved: true }))).ok, true);
  });

  test('absent windows keep pre-T-317 behaviour: only the single-amount cap applies', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 100, currency: 'USD' });

    assert.equal((await gateway.executeTool(spendArgs(conn.id, 90, { approved: true }))).ok, true);
    assert.equal((await gateway.executeTool(spendArgs(conn.id, 90, { approved: true }))).ok, true);
  });

  test('malformed mandate values are rejected at connect time instead of silently disabling caps', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl);
    await assert.rejects(
      stripeConn(gateway, { maxDailyAmount: 'lots' }),
      (err) => err.code === 'VALIDATION',
    );
    await assert.rejects(
      stripeConn(gateway, { fourEyesThreshold: -1 }),
      (err) => err.code === 'VALIDATION',
    );
  });
});

describe('four-eyes spend approval (T-318)', () => {
  const mandate = { maxSingleAmount: 1000, maxDailyAmount: 1000, fourEyesThreshold: 50 };

  test('valid signed approval from a distinct approver executes and is audit-logged with approver != agent', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    const result = await gateway.executeTool(spendArgs(conn.id, 60, {
      agentId: 'agent-1', approval: sign(clock, conn.id, { amount: 60 }),
    }));
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    // The decision entry is followed by its T-319 settlement entry; assert
    // on the decision entry itself.
    const entry = (await store.listAudit()).find((e) => e.decision === 'allow');
    assert.equal(entry.decision, 'allow');
    assert.equal(entry.agentId, 'agent-1');
    assert.equal(entry.approverId, 'human-1');
    assert.notEqual(entry.approverId, entry.agentId);
    assert.equal(verifyChain(await store.listAudit()).valid, true);
  });

  test('self-approval is rejected even with a valid signature', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 60, {
        agentId: 'agent-1', approval: sign(clock, conn.id, { amount: 60, approverId: 'agent-1' }),
      })),
      (err) => err.code === 'SELF_APPROVAL',
    );
    assert.equal(calls.length, 0);
    const entry = (await store.listAudit()).at(-1);
    assert.equal(entry.reason, 'SELF_APPROVAL');
    assert.equal(entry.approverId, 'agent-1');
    assert.equal(entry.agentId, 'agent-1');
  });

  test('expired approval is rejected', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    const old = new Date(clock.ms - (DEFAULT_APPROVAL_TTL_SECONDS + 60) * 1000).toISOString();
    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 60, {
        agentId: 'agent-1', approval: sign(clock, conn.id, { amount: 60, timestamp: old }),
      })),
      (err) => err.code === 'APPROVAL_EXPIRED',
    );
    assert.equal(calls.length, 0);
  });

  test('spend at the threshold without a signed approval is refused as FOUR_EYES_REQUIRED', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 60, { approved: true, agentId: 'agent-1' })),
      (err) => err.code === 'FOUR_EYES_REQUIRED',
    );
    assert.equal(calls.length, 0);
  });

  test('tampered approval record fails signature verification', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    const approval = sign(clock, conn.id, { amount: 60 });
    approval.amount = 61; // tamper after signing
    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 61, { agentId: 'agent-1', approval })),
      (err) => err.code === 'APPROVAL_INVALID',
    );
    assert.equal(calls.length, 0);
  });

  test('below the threshold the legacy approved path still works', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, mandate);

    assert.equal((await gateway.executeTool(spendArgs(conn.id, 40, { approved: true, agentId: 'agent-1' }))).ok, true);
  });

  test('threshold configured but no server approval key fails closed', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now }); // no approvalKey
    const conn = await stripeConn(gateway, mandate);

    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 60, { approved: true, agentId: 'agent-1', approval: sign(clock, conn.id, { amount: 60 }) })),
      (err) => err.code === 'APPROVAL_KEY_NOT_CONFIGURED',
    );
    assert.equal(calls.length, 0);
  });

  test('cumulative budget is re-checked at approval presentation: window filled after signing denies the approved spend', async () => {
    const clock = makeClock();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 100, fourEyesThreshold: 80 });

    // Human signs approval for 90 while the daily window is empty.
    const approval = sign(clock, conn.id, { amount: 90 });
    // A below-threshold spend fills half the window in the meantime.
    assert.equal((await gateway.executeTool(spendArgs(conn.id, 50, { approved: true, agentId: 'agent-1' }))).ok, true);
    assert.equal(calls.length, 1);

    // Presenting the (still unexpired, correctly signed) approval now
    // re-derives the window: 50 used + 90 > cap 100 -> denied.
    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id, 90, { agentId: 'agent-1', approval })),
      (err) => err.code === 'SPEND_LIMIT_WINDOW_DAILY' && /used 50 \+ amount 90 exceeds cap 100/.test(err.message),
    );
    assert.equal(calls.length, 1, 're-checked denial must not reach upstream');
  });
});
