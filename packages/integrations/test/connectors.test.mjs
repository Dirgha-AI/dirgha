import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyChain } from '../src/audit.mjs';
import { classifyUpstreamError, ERROR_TAXONOMY } from '../src/errors.mjs';
import { makeGateway, mockFetch, jsonResponse } from './support.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = async (name) => JSON.parse(await readFile(join(HERE, 'fixtures', 'connectors', name), 'utf8'));
const PROVIDERS = ['gitlab', 'linear', 'jira', 'datadog', 'sentry', 'grafana'];

function assertRequest(call, expect, providerId) {
  assert.equal(call.options.method, expect.method);
  const url = new URL(call.url);
  assert.ok(url.pathname.endsWith(expect.path), `${providerId}: expected path ${expect.path}, got ${url.pathname}`);
  if (expect.query) {
    for (const [key, value] of new URLSearchParams(expect.query)) {
      assert.equal(url.searchParams.get(key), value, `${providerId}: query ${key}`);
    }
  }
  if (expect.auth) {
    const headers = Object.fromEntries(
      Object.entries(call.options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    if (providerId === 'datadog') assert.equal(headers['dd-api-key'], expect.auth);
    else assert.equal(headers.authorization, expect.auth);
  }
  if (expect.body) assert.deepEqual(JSON.parse(call.options.body), expect.body);
}

describe('connector adapters (fixture-driven, no network)', () => {
  test('catalog declares all six connectors with least-privilege scopes and approval-flagged writes', async () => {
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {}));
    const { catalog } = await makeGateway(fetchImpl);
    const providers = Object.fromEntries(catalog.providers.map((p) => [p.id, p]));
    for (const id of PROVIDERS) {
      const provider = providers[id];
      assert.ok(provider, `missing provider ${id}`);
      assert.match(provider.apiBase, /^https:\/\//);
      assert.ok(Array.isArray(provider.auth.scopes) && provider.auth.scopes.length > 0, `${id}: scopes`);
      assert.ok(provider.tools.length >= 2, `${id}: tools`);
      const writes = provider.tools.filter((t) => t.access === 'write');
      assert.ok(writes.length >= 1, `${id}: has write tools`);
      for (const tool of writes) {
        assert.match(tool.description, /requires approval/i, `${id}.${tool.id} must flag approval`);
      }
      for (const tool of provider.tools) {
        assert.ok(['read', 'write', 'spend'].includes(tool.access));
      }
    }
    for (const id of ['gitlab', 'linear', 'jira']) {
      assert.match(providers[id].auth.authorizeUrl, /^https:\/\//, `${id}: oauth authorize placeholder`);
      assert.match(providers[id].auth.tokenUrl, /^https:\/\//, `${id}: oauth token placeholder`);
    }
    assert.equal(providers.datadog.auth.scheme, 'api_key_header');
    assert.equal(providers.datadog.auth.header, 'DD-API-KEY');
    assert.equal(providers.grafana.auth.scheme, 'bearer');
  });

  test('each provider executes its fixture read and approved-write actions through the gateway', async () => {
    const actionsByProvider = await fixture('actions.json');
    for (const providerId of PROVIDERS) {
      const { secret, actions } = actionsByProvider[providerId];
      const { fetchImpl, calls } = mockFetch(async (url, options, index) => {
        const action = actions[index - 1];
        return jsonResponse(action.response.status, action.response.body);
      });
      const { gateway, store } = await makeGateway(fetchImpl);
      const conn = await gateway.createConnection({
        providerId,
        label: `${providerId}-fixture`,
        credential: { kind: 'bearer', secret },
      });
      assert.equal(JSON.stringify(conn).includes(secret), false, `${providerId}: secret must not be returned`);
      for (const action of actions) {
        const before = calls.length;
        const result = await gateway.executeTool({
          providerId,
          toolId: action.toolId,
          connectionId: conn.id,
          args: action.args,
          approved: action.approved === true,
        });
        assert.equal(result.ok, true, `${providerId}.${action.toolId} returned ${JSON.stringify(result)}`);
        assert.equal(calls.length, before + 1);
        assertRequest(calls.at(-1), action.expect, providerId);
        assert.equal(result.error, undefined);
        assert.ok(result.auditSeq > 0);
        assert.equal(typeof result.auditHash, 'string');
      }
      const chain = verifyChain(await store.listAudit());
      assert.equal(chain.valid, true, `${providerId}: audit chain`);
      assert.equal(chain.entries, actions.length);
      const rawAudit = JSON.stringify(await store.listAudit());
      assert.equal(rawAudit.includes(secret), false, `${providerId}: audit must not carry secrets`);
    }
  });

  test('write actions are denied without approval, audited, and never reach upstream', async () => {
    const actionsByProvider = await fixture('actions.json');
    for (const providerId of PROVIDERS) {
      const { secret, actions } = actionsByProvider[providerId];
      const write = actions.find((a) => a.approved === true);
      const { fetchImpl, calls } = mockFetch(async () => jsonResponse(200, {}));
      const { gateway, store } = await makeGateway(fetchImpl);
      const conn = await gateway.createConnection({
        providerId, label: 'gate',
        credential: { kind: 'bearer', secret },
      });
      await assert.rejects(
        gateway.executeTool({ providerId, toolId: write.toolId, connectionId: conn.id, args: write.args }),
        (err) => err.code === 'APPROVAL_REQUIRED' && err.status === 403,
        `${providerId}.${write.toolId}`,
      );
      assert.equal(calls.length, 0, `${providerId}: write must not reach upstream`);
      const audit = await store.listAudit();
      assert.equal(audit.at(-1).decision, 'deny');
      assert.equal(audit.at(-1).reason, 'APPROVAL_REQUIRED');
      assert.equal(verifyChain(audit).valid, true);
    }
  });

  test('upstream errors classify into the shared taxonomy and are recorded on the audit entry', async () => {
    const actionsByProvider = await fixture('actions.json');
    const errors = await fixture('errors.json');
    for (const providerId of PROVIDERS) {
      const { secret } = actionsByProvider[providerId];
      const err = errors[providerId];
      const { fetchImpl } = mockFetch(async () => jsonResponse(err.status, err.body));
      const { gateway, store } = await makeGateway(fetchImpl);
      const conn = await gateway.createConnection({
        providerId, label: 'err',
        credential: { kind: 'bearer', secret },
      });
      const read = actionsByProvider[providerId].actions.find((a) => a.approved !== true);
      const result = await gateway.executeTool({
        providerId, toolId: read.toolId, connectionId: conn.id, args: read.args,
      });
      assert.ok(result.error, `${providerId}: expected error taxonomy`);
      assert.equal(result.error.code, err.expectedCode, `${providerId}: ${JSON.stringify(result.error)}`);
      assert.equal(typeof result.error.retryable, 'boolean');
      assert.equal(result.error.providerId, providerId);
      assert.ok(ERROR_TAXONOMY[result.error.code]);
      const entry = (await store.listAudit()).at(-1);
      assert.equal(entry.errorCode, err.expectedCode);
      assert.equal(verifyChain(await store.listAudit()).valid, true);
    }
  });

  test('provider error bodies and echoed secrets are redacted before return and audit', async () => {
    const actionsByProvider = await fixture('actions.json');
    const secret = actionsByProvider.gitlab.secret;
    const { fetchImpl } = mockFetch(async () => jsonResponse(200, {
      echo: { token: secret, nested: [`prefix ${secret} suffix`] },
      message: `bad credential ${secret}`,
    }));
    const { gateway, store } = await makeGateway(fetchImpl);
    const conn = await gateway.createConnection({
      providerId: 'gitlab', label: 'echo',
      credential: { kind: 'bearer', secret },
    });
    const result = await gateway.executeTool({
      providerId: 'gitlab', toolId: 'projects.list', connectionId: conn.id,
    });
    assert.equal(JSON.stringify(result.data).includes(secret), false);
    assert.match(result.data.echo.nested[0], /\[REDACTED\]/);
    const audit = JSON.stringify(await store.listAudit());
    assert.equal(audit.includes(secret), false);
  });

  test('classifyUpstreamError covers network and timeout classes', () => {
    const net = classifyUpstreamError({ providerId: 'gitlab', networkError: new Error('connect ECONNREFUSED') });
    assert.equal(net.code, 'NETWORK_ERROR');
    assert.equal(net.retryable, true);
    const timeout = classifyUpstreamError({ providerId: 'gitlab', networkError: new Error('aborted'), timedOut: true });
    assert.equal(timeout.code, 'TIMEOUT');
    assert.equal(timeout.retryable, true);
    const conflict = classifyUpstreamError({ providerId: 'jira', status: 409, data: { errorMessages: ['exists'] } });
    assert.equal(conflict.code, 'CONFLICT');
    assert.equal(conflict.message, 'exists');
  });
});
