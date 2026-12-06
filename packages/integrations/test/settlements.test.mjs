import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyChain, buildEntry, hashEntry, findSettlementByPaymentId, listSettlements } from '../src/audit.mjs';
import { signApproval } from '../src/approvals.mjs';
import { createHttpServer } from '../src/server.mjs';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

const APPROVAL_KEY = 'test-approval-key-not-a-real-secret';
const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');

function makeClock(startMs = BASE_MS) {
  const clock = {
    ms: startMs,
    now: () => new Date(clock.ms),
    iso: () => new Date(clock.ms).toISOString(),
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

function spendArgs(connId, extra = {}) {
  return {
    providerId: 'stripe', toolId: 'payment_links.create', connectionId: connId,
    amount: 60, approved: true, agentId: 'agent-1',
    args: { body: { line_items: [{ price: 'price_1', quantity: 1 }] } },
    ...extra,
  };
}

const clone = (entries) => JSON.parse(JSON.stringify(entries));

describe('settlement evidence records (T-319)', () => {
  test('sandbox spend yields a settlement record linked to its decision entry with all fields', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_123', url: 'https://buy.stripe.com/test' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 500, currency: 'USD' });

    const result = await gateway.executeTool(spendArgs(conn.id));
    assert.equal(result.ok, true);
    assert.equal(result.paymentId, 'plink_123');
    assert.equal(typeof result.settlementSeq, 'number');

    const audit = await store.listAudit();
    assert.equal(audit.length, 2);
    const [decision, settlementEntry] = audit;
    assert.equal(decision.decision, 'allow');
    assert.equal(decision.settlement, null);
    assert.equal(settlementEntry.decision, 'settlement');
    assert.equal(settlementEntry.reason, 'SETTLEMENT_RECORDED');
    assert.equal(settlementEntry.seq, result.settlementSeq);
    assert.equal(settlementEntry.prevHash, decision.hash);
    assert.equal(settlementEntry.amount, 60);
    assert.equal(settlementEntry.agentId, 'agent-1');
    assert.deepEqual(
      {
        paymentId: settlementEntry.settlement.paymentId,
        currency: settlementEntry.settlement.currency,
        decisionSeq: settlementEntry.settlement.decisionSeq,
        approvalRef: settlementEntry.settlement.approvalRef,
      },
      { paymentId: 'plink_123', currency: 'USD', decisionSeq: decision.seq, approvalRef: 'approved:true' },
    );
    assert.equal(settlementEntry.settlement.paymentIdReason, null);
    assert.ok(settlementEntry.settlement.ruleIds.includes('SPEND_APPROVED'));
    assert.ok(settlementEntry.settlement.ruleIds.includes('MANDATE_MAX_SINGLE_AMOUNT'));
    assert.ok(settlementEntry.settlement.ruleIds.includes('MANDATE_MAX_DAILY_AMOUNT'));
    assert.equal(verifyChain(audit).valid, true);
  });

  test('four-eyes spend records the approver in the settlement evidence', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_9' }));
    const { gateway, store } = await makeGateway(fetchImpl, { now: clock.now, approvalKey: APPROVAL_KEY });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, fourEyesThreshold: 50, currency: 'EUR' });
    const approval = signApproval({
      approverId: 'human-1', agentId: 'agent-1', providerId: 'stripe', toolId: 'payment_links.create',
      connectionId: conn.id, amount: 60, timestamp: clock.iso(),
    }, APPROVAL_KEY);

    const result = await gateway.executeTool(spendArgs(conn.id, { approved: false, approval }));
    assert.equal(result.ok, true);
    const settlementEntry = (await store.listAudit()).find((e) => e.decision === 'settlement');
    assert.equal(settlementEntry.approverId, 'human-1');
    assert.equal(settlementEntry.settlement.approvalRef, 'four-eyes:human-1');
    assert.equal(settlementEntry.settlement.currency, 'EUR');
    assert.ok(settlementEntry.settlement.ruleIds.includes('FOUR_EYES_APPROVAL'));
  });

  test('explicit currency argument wins over the mandate currency', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_eur' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, currency: 'USD' });

    await gateway.executeTool(spendArgs(conn.id, { currency: 'EUR' }));
    const settlementEntry = (await store.listAudit()).find((e) => e.decision === 'settlement');
    assert.equal(settlementEntry.settlement.currency, 'EUR');
  });

  test('failed upstream creates no settlement record (decision entry still exists)', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(402, { error: 'card declined' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000 });

    const result = await gateway.executeTool(spendArgs(conn.id));
    assert.equal(result.ok, false);
    assert.equal(result.settlementSeq, null);
    assert.equal(result.paymentId, null);

    // SEC-GAP-1: pre-fetch intent entry plus a failure outcome entry, and
    // still no settlement.
    const audit = await store.listAudit();
    assert.equal(audit.length, 2);
    assert.equal(audit[0].decision, 'allow');
    assert.equal(audit[0].status, null);
    assert.equal(audit[1].decision, 'failure');
    assert.equal(audit[1].reason, 'UPSTREAM_FAILED');
    assert.equal(audit[1].status, 402);
    assert.deepEqual(await gateway.listSettlements(), []);
    assert.equal(verifyChain(audit).valid, true);
  });

  test('upstream success without a transaction id still records settlement with null payment id and a reason', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { status: 'created' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000 });

    const result = await gateway.executeTool(spendArgs(conn.id));
    assert.equal(result.ok, true);
    assert.equal(result.paymentId, null);
    assert.notEqual(result.settlementSeq, null);

    const settlementEntry = (await store.listAudit()).find((e) => e.decision === 'settlement');
    assert.equal(settlementEntry.settlement.paymentId, null);
    assert.match(settlementEntry.settlement.paymentIdReason, /no provider transaction id/);
    assert.equal(settlementEntry.settlement.currency, null);
  });

  test('tampering with the settlement entry breaks verifyChain at that entry', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_123' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, currency: 'USD' });
    await gateway.executeTool(spendArgs(conn.id));

    const tamperedPayment = clone(await store.listAudit());
    tamperedPayment[1].settlement.paymentId = 'plink_forged';
    const v1 = verifyChain(tamperedPayment);
    assert.equal(v1.valid, false);
    assert.equal(v1.at, 1);

    const tamperedAmount = clone(await store.listAudit());
    tamperedAmount[1].settlement.decisionSeq = 99;
    const v2 = verifyChain(tamperedAmount);
    assert.equal(v2.valid, false);
    assert.equal(v2.at, 1);
  });

  test('query by payment id round-trips through gateway and audit helpers', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_query_1' }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000 });
    const result = await gateway.executeTool(spendArgs(conn.id));

    const viaGateway = await gateway.getSettlementByPaymentId('plink_query_1');
    assert.equal(viaGateway.length, 1);
    assert.equal(viaGateway[0].seq, result.settlementSeq);
    assert.equal(viaGateway[0].settlement.paymentId, 'plink_query_1');

    const entries = await store.listAudit();
    assert.equal(findSettlementByPaymentId(entries, 'plink_query_1').length, 1);
    assert.deepEqual(findSettlementByPaymentId(entries, 'plink_nope'), []);
    assert.deepEqual(findSettlementByPaymentId(entries, ''), []);
    assert.deepEqual(await gateway.getSettlementByPaymentId('plink_nope'), []);
    assert.equal(listSettlements(entries).length, 1);
  });

  test('settlement entries do not double-count against mandate windows', async () => {
    const clock = makeClock();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl, { now: clock.now });
    const conn = await stripeConn(gateway, { maxSingleAmount: 1000, maxDailyAmount: 100 });

    assert.equal((await gateway.executeTool(spendArgs(conn.id))).ok, true);
    // If the settlement entry counted as spend, used would read 120 here.
    await assert.rejects(
      gateway.executeTool(spendArgs(conn.id)),
      (err) => err.code === 'SPEND_LIMIT_WINDOW_DAILY' && /used 60 \+ amount 60/.test(err.message),
    );
  });

  test('HTTP export: GET /audit/settlements?paymentId= is token-gated and round-trips', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, { id: 'plink_http_1' }));
    const made = await makeGateway(fetchImpl);
    const conn = await stripeConn(made.gateway, { maxSingleAmount: 1000, currency: 'USD' });
    await made.gateway.executeTool(spendArgs(conn.id));

    const server = createHttpServer({ ...made, gatewayToken: 'gateway-test-token' });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const unauthed = await fetch(`${base}/audit/settlements?paymentId=plink_http_1`);
      assert.equal(unauthed.status, 401);

      const found = await (await fetch(`${base}/audit/settlements?paymentId=plink_http_1`, {
        headers: { authorization: 'Bearer gateway-test-token' },
      })).json();
      assert.equal(found.ok, true);
      assert.equal(found.settlements.length, 1);
      assert.equal(found.settlements[0].settlement.paymentId, 'plink_http_1');
      assert.equal(found.settlements[0].settlement.currency, 'USD');

      const all = await (await fetch(`${base}/audit/settlements`, {
        headers: { authorization: 'Bearer gateway-test-token' },
      })).json();
      assert.equal(all.settlements.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('pre-T-319 audit entries still verify (backward compatibility)', () => {
  test('mixed chain of old-format and settlement entries verifies and queries', () => {
    const ts = '2026-06-01T12:00:00.000Z';
    // Rebuild entries exactly as older code stored them: hash over the keys
    // present at the time (no settlement amount/agent keys on the oldest).
    function storedEntry(seq, prevHash, fields, dropKeys = []) {
      const entry = buildEntry(seq, prevHash, { ts, ...fields });
      for (const key of dropKeys) delete entry[key];
      const { hash, ...rest } = entry;
      entry.hash = hashEntry(rest);
      return entry;
    }
    const e1 = storedEntry(1, 'GENESIS', {
      connectionId: 'c1', providerId: 'stripe', toolId: 'payment_links.create',
      access: 'spend', decision: 'allow', reason: 'SPEND_APPROVED', status: 200,
    }, ['settlement', 'amount', 'agentId', 'approverId']); // pre-T-317 shape
    const e2 = storedEntry(2, e1.hash, {
      connectionId: 'c1', providerId: 'stripe', toolId: 'payment_links.create',
      access: 'spend', decision: 'allow', reason: 'SPEND_APPROVED', status: 200, amount: 25,
    }, ['settlement']); // T-317/T-318 shape, pre-T-319
    const e3 = storedEntry(3, e2.hash, {
      connectionId: 'c1', providerId: 'stripe', toolId: 'payment_links.create',
      access: 'spend', decision: 'settlement', reason: 'SETTLEMENT_RECORDED', status: 200, amount: 25,
      settlement: {
        paymentId: 'plink_old', paymentIdReason: null, currency: 'USD',
        ruleIds: ['SPEND_APPROVED'], decisionSeq: 2, approvalRef: 'approved:true',
      },
    });

    const chain = [e1, e2, e3];
    assert.deepEqual(verifyChain(chain), { valid: true, entries: 3 });
    assert.equal(listSettlements(chain).length, 1);
    assert.equal(findSettlementByPaymentId(chain, 'plink_old')[0].seq, 3);
  });
});
