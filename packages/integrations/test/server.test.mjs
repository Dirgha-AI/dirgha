import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpServer } from '../src/server.mjs';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

const TOKEN = 'gateway-test-token';

describe('http server', () => {
  let server;
  let base;
  let gateway;

  before(async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, [{ name: 'repo-a' }]));
    const made = await makeGateway(fetchImpl);
    gateway = made.gateway;
    server = createHttpServer({ ...made, gatewayToken: TOKEN });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test('health and providers are public', async () => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.providers, 15);
    const providers = await (await fetch(`${base}/providers`)).json();
    assert.equal(providers.providers.length, 15);
  });

  test('protected routes reject missing and wrong tokens', async () => {
    assert.equal((await fetch(`${base}/connections`)).status, 401);
    const wrong = await fetch(`${base}/connections`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
  });

  test('create connection returns no credential material; execute + audit verify work', async () => {
    const created = await fetch(`${base}/connections`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'github', label: 'http-test',
        credential: { kind: 'bearer', secret: 'http-secret-value' },
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(JSON.stringify(createdBody).includes('http-secret-value'), false);
    const connectionId = createdBody.connection.id;

    const executed = await fetch(`${base}/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'github', toolId: 'repos.list_mine', connectionId }),
    });
    assert.equal(executed.status, 200);
    const executedBody = await executed.json();
    assert.equal(executedBody.result.ok, true);

    const verify = await (await fetch(`${base}/audit/verify`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })).json();
    assert.equal(verify.verification.valid, true);
  });

  test('search is public and finds tools', async () => {
    const body = await (await fetch(`${base}/tools/search?q=send%20email`)).json();
    assert.ok(body.results.some((r) => r.toolId === 'messages.send'));
  });

  test('gateway exposes the same surface for reuse', async () => {
    assert.equal(typeof gateway.executeTool, 'function');
  });
});
