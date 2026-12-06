import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault } from '../src/vault.mjs';
import { createStore } from '../src/store.mjs';
import { verifyChain } from '../src/audit.mjs';
import { makeGateway, mockFetch, jsonResponse, TEST_KEY } from './support.mjs';

async function githubConn(gateway, extra = {}) {
  return gateway.createConnection({
    providerId: 'github',
    label: 'test-token',
    credential: { kind: 'bearer', secret: 'test-token-value-123' },
    ...extra,
  });
}

describe('gateway execution', () => {
  test('read tool injects the bearer token server-side and audits allow', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, [{ name: 'repo-a' }]));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway);

    const result = await gateway.executeTool({
      providerId: 'github', toolId: 'repos.list_mine', connectionId: conn.id,
      args: { query: { per_page: 2 } },
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, [{ name: 'repo-a' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.headers.authorization, 'Bearer test-token-value-123');
    assert.match(calls[0].url, /per_page=2/);
    const chain = verifyChain(await store.listAudit());
    assert.equal(chain.valid, true);
    assert.equal(chain.entries, 1);
  });

  test('write tool without approval is denied, audited, and never reaches upstream', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(201, { id: 1 }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway);

    await assert.rejects(
      gateway.executeTool({
        providerId: 'github', toolId: 'issues.create', connectionId: conn.id,
        args: { pathParams: { owner: 'o', repo: 'r' }, body: { title: 'x' } },
      }),
      (err) => err.code === 'APPROVAL_REQUIRED' && err.status === 403,
    );
    assert.equal(calls.length, 0);
    const audit = await store.listAudit();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].decision, 'deny');
    assert.equal(audit[0].reason, 'APPROVAL_REQUIRED');
    assert.equal(verifyChain(audit).valid, true);
  });

  test('write tool with approval executes with path substitution', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(201, { id: 7 }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway);

    const result = await gateway.executeTool({
      providerId: 'github', toolId: 'issues.create', connectionId: conn.id, approved: true,
      args: { pathParams: { owner: 'acme', repo: 'widgets' }, body: { title: 'Bug' } },
    });
    assert.equal(result.ok, true);
    assert.match(calls[0].url, /\/repos\/acme\/widgets\/issues$/);
    assert.deepEqual(JSON.parse(calls[0].options.body), { title: 'Bug' });
  });

  test('spend tool enforces the mandate cap', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, { id: 'plink_1' }));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await gateway.createConnection({
      providerId: 'stripe', label: 'live',
      credential: { kind: 'bearer', secret: 'sk_test_123' },
      mandate: { maxSingleAmount: 100, currency: 'USD' },
    });

    await assert.rejects(
      gateway.executeTool({
        providerId: 'stripe', toolId: 'payment_links.create', connectionId: conn.id,
        approved: true, amount: 250, args: { body: { line_items: [{ price: 'price_1', quantity: 1 }] } },
      }),
      (err) => err.code === 'SPEND_LIMIT',
    );
    const ok = await gateway.executeTool({
      providerId: 'stripe', toolId: 'payment_links.create', connectionId: conn.id,
      approved: true, amount: 50, args: { body: { line_items: [{ price: 'price_1', quantity: 1 }] } },
    });
    assert.equal(ok.ok, true);
    assert.equal(calls.length, 1);
    // Stripe: secret as Basic username, form-encoded body.
    assert.equal(calls[0].options.headers.authorization, `Basic ${Buffer.from('sk_test_123:').toString('base64')}`);
    assert.match(calls[0].options.body, /line_items%5B0%5D%5Bprice%5D=price_1/);
  });

  test('allow-list restricts a connection to named tools only', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, []));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway, { allowedTools: ['repos.list_mine'] });
    await assert.rejects(
      gateway.executeTool({ providerId: 'github', toolId: 'pulls.list', connectionId: conn.id, args: { pathParams: { owner: 'o', repo: 'r' } } }),
      (err) => err.code === 'TOOL_NOT_ALLOWED',
    );
    assert.equal(calls.length, 0);
  });

  test('connection/provider mismatch and revoked connections are denied', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway);
    await assert.rejects(
      gateway.executeTool({ providerId: 'slack', toolId: 'users.list', connectionId: conn.id }),
      (err) => err.code === 'CONNECTION_PROVIDER_MISMATCH',
    );
    await gateway.revokeConnection(conn.id);
    await assert.rejects(
      gateway.executeTool({ providerId: 'github', toolId: 'repos.list_mine', connectionId: conn.id }),
      (err) => err.code === 'CONNECTION_REVOKED',
    );
  });

  test('missing path parameters fail validation before any upstream call', async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, {}));
    const { gateway } = await makeGateway(fetchImpl);
    const conn = await githubConn(gateway);
    await assert.rejects(
      gateway.executeTool({ providerId: 'github', toolId: 'issues.list', connectionId: conn.id, args: {} }),
      (err) => err.code === 'VALIDATION' && /owner/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  test('credentials are encrypted at rest and never listed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-integrations-test-'));
    const file = join(dir, 'store.json');
    const { loadCatalog, createCatalogIndex } = await import('../src/catalog.mjs');
    const { DEFAULT_CATALOG } = await import('../src/runtime.mjs');
    const { createGateway } = await import('../src/gateway.mjs');
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    const store = createStore({ file, vault: createVault(TEST_KEY) });
    await store.init();
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {}));
    const gateway = createGateway({ catalog, store, fetchImpl });

    const conn = await gateway.createConnection({
      providerId: 'github', label: 'file-test',
      credential: { kind: 'bearer', secret: 'PLAINTEXT-SECRET-DO-NOT-LEAK' },
    });
    assert.equal(JSON.stringify(conn).includes('PLAINTEXT-SECRET'), false);
    const onDisk = await readFile(file, 'utf8');
    assert.equal(onDisk.includes('PLAINTEXT-SECRET'), false);
    assert.equal(onDisk.includes('aes-256-gcm'), true);
  });

  test('oauth exchange stores tokens and refresh happens server-side', async () => {
    const { fetchImpl, calls } = mockFetch(async (url) => {
      if (url.includes('oauth/access_token')) {
        return jsonResponse(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
      }
      if (url.includes('api.github.com')) return jsonResponse(200, [{ name: 'after-refresh' }]);
      return jsonResponse(404, {});
    });
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await gateway.exchangeOAuthCode({
      providerId: 'github', code: 'code-123', clientId: 'cid', clientSecret: 'csecret', label: 'oauth',
    });
    assert.equal(conn.providerId, 'github');
    assert.equal(JSON.stringify(conn).includes('access-1'), false);

    // Force expiry in the stored record, then execute: gateway must refresh first.
    const internal = await store.getDecryptedConnection(conn.id);
    await store.updateCredential(conn.id, { ...internal.credential, expiresAt: new Date(Date.now() - 1000).toISOString() });

    // Refresh endpoint is the same tokenUrl; handler above returns access-1 again.
    const result = await gateway.executeTool({ providerId: 'github', toolId: 'repos.list_mine', connectionId: conn.id });
    assert.equal(result.ok, true);
    const apiCall = calls.find((c) => c.url.includes('api.github.com'));
    assert.equal(apiCall.options.headers.authorization, 'Bearer access-1');
    assert.ok(calls.some((c) => c.url.includes('oauth/access_token')), 'a refresh grant was posted');
  });
});
