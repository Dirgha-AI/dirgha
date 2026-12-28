import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

async function instaboxConn(gateway, extra = {}) {
  return gateway.createConnection({
    providerId: 'instabox',
    label: 'heavy-processing',
    credential: { kind: 'token', secret: 'ibk_test_key_123' },
    ...extra,
  });
}

async function makeExecGateway(fetchImpl) {
  const { loadCatalog, createCatalogIndex } = await import('../src/catalog.mjs');
  const { DEFAULT_CATALOG } = await import('../src/runtime.mjs');
  const { createVault } = await import('../src/vault.mjs');
  const { createStore } = await import('../src/store.mjs');
  const { createGateway } = await import('../src/gateway.mjs');
  const { TEST_KEY } = await import('./support.mjs');
  const catalog = structuredClone(await loadCatalog(DEFAULT_CATALOG));
  catalog.providers.find((p) => p.id === 'instabox').tools.find((t) => t.id === 'machines.exec').timeoutMs = 25;
  const store = createStore({ vault: createVault(TEST_KEY) });
  await store.init();
  const gateway = createGateway({ catalog: createCatalogIndex(catalog), store, fetchImpl });
  const conn = await gateway.createConnection({
    providerId: 'instabox', label: 'timeout', credential: { kind: 'token', secret: 'ibk_test_key_123' },
  });
  return { gateway, conn };
}

function execArgs() {
  return {
    providerId: 'instabox', toolId: 'machines.exec', approved: true,
    args: { pathParams: { id: 'm_abc123' }, body: { cmd: 'sleep 1' } },
  };
}

describe('instabox provider', () => {
  test('read tool sends the API key in X-API-Key and lists machines', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { machines: [{ id: 'm_abc', name: 'dev' }] }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await instaboxConn(gateway);

    const result = await gateway.executeTool({ providerId: 'instabox', toolId: 'machines.list', connectionId: conn.id });

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.instabox.sh/v1/machines');
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.headers['X-API-Key'], 'ibk_test_key_123');
    assert.equal(calls[0].options.headers.authorization, undefined);
    assert.equal(calls[0].options.redirect, 'manual');
  });

  test('a per-tool timeoutMs overrides the gateway default for long exec calls', async () => {
    const fetchImpl = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    const { gateway, conn } = await makeExecGateway(fetchImpl);
    const started = Date.now();
    await assert.rejects(
      gateway.executeTool({ ...execArgs(), connectionId: conn.id }),
      (err) => err.code === 'UPSTREAM_ERROR' && err.errorCode === 'TIMEOUT',
    );
    assert.ok(Date.now() - started < 1000, 'per-tool timeoutMs should abort well before the 15s default');
  });

  test('a safeFetch abort rejection is classified as TIMEOUT', async () => {
    const fetchImpl = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('safe fetch aborted');
        err.name = 'SafeFetchError';
        err.code = 'aborted';
        reject(err);
      });
    });
    const { gateway, conn } = await makeExecGateway(fetchImpl);
    await assert.rejects(
      gateway.executeTool({ ...execArgs(), connectionId: conn.id }),
      (err) => err.code === 'UPSTREAM_ERROR' && err.errorCode === 'TIMEOUT',
    );
  });

  test('create is approval-gated and sends a fresh Idempotency-Key', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(202, { operationId: 'op_1' }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await instaboxConn(gateway);

    await assert.rejects(
      gateway.executeTool({
        providerId: 'instabox', toolId: 'machines.create', connectionId: conn.id,
        args: { body: { name: 'heavy', vcpus: 8, memMiB: 16384 } },
      }),
      (err) => err.code === 'APPROVAL_REQUIRED' && err.status === 403,
    );
    assert.equal(calls.length, 0);

    const first = await gateway.executeTool({
      providerId: 'instabox', toolId: 'machines.create', connectionId: conn.id, approved: true,
      args: { body: { name: 'heavy', vcpus: 8, memMiB: 16384 } },
    });
    const second = await gateway.executeTool({
      providerId: 'instabox', toolId: 'machines.create', connectionId: conn.id, approved: true,
      args: { body: { name: 'heavy', vcpus: 8, memMiB: 16384 } },
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(calls.length, 2);
    assert.match(calls[0].options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    assert.notEqual(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
    assert.deepEqual(JSON.parse(calls[0].options.body), { name: 'heavy', vcpus: 8, memMiB: 16384 });
  });

  test('exec forwards the command and returns stdout and exit code', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { stdout: 'ok\n', stderr: '', exitCode: 0, timedOut: false }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await instaboxConn(gateway);

    const result = await gateway.executeTool({
      providerId: 'instabox', toolId: 'machines.exec', connectionId: conn.id, approved: true,
      args: { pathParams: { id: 'm_abc123' }, body: { cmd: 'python3 train.py', timeoutSeconds: 600 } },
    });

    assert.equal(result.ok, true);
    assert.equal(result.data.exitCode, 0);
    assert.equal(calls[0].url, 'https://api.instabox.sh/v1/machines/m_abc123/exec');
    assert.deepEqual(JSON.parse(calls[0].options.body), { cmd: 'python3 train.py', timeoutSeconds: 600 });
  });

  test('delete sends X-Confirm-Delete equal to the machine id and an Idempotency-Key', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(204, ''));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await instaboxConn(gateway);

    const result = await gateway.executeTool({
      providerId: 'instabox', toolId: 'machines.delete', connectionId: conn.id, approved: true,
      args: { pathParams: { id: 'm_abc123' } },
    });

    assert.equal(result.ok, true);
    assert.equal(calls[0].options.method, 'DELETE');
    assert.equal(calls[0].url, 'https://api.instabox.sh/v1/machines/m_abc123');
    assert.equal(calls[0].options.headers['X-Confirm-Delete'], 'm_abc123');
    assert.match(calls[0].options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
  });

  test('lifecycle writes require approval and a machine id before any upstream call', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(202, { operationId: 'op_2' }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await instaboxConn(gateway);

    await assert.rejects(
      gateway.executeTool({
        providerId: 'instabox', toolId: 'machines.suspend', connectionId: conn.id,
        args: { pathParams: { id: 'm_abc123' } },
      }),
      (err) => err.code === 'APPROVAL_REQUIRED',
    );
    await assert.rejects(
      gateway.executeTool({
        providerId: 'instabox', toolId: 'machines.suspend', connectionId: conn.id, approved: true, args: {},
      }),
      (err) => err.code === 'VALIDATION' && /id/.test(err.message),
    );
    assert.equal(calls.length, 0);

    const ok = await gateway.executeTool({
      providerId: 'instabox', toolId: 'machines.suspend', connectionId: conn.id, approved: true,
      args: { pathParams: { id: 'm_abc123' } },
    });
    assert.equal(ok.ok, true);
    assert.equal(calls[0].url, 'https://api.instabox.sh/v1/machines/m_abc123/suspend');
    assert.match(calls[0].options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
  });
});
