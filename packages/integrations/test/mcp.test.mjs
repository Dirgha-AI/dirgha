import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createMcpHandler } from '../src/mcp.mjs';
import { signApproval } from '../src/approvals.mjs';

const MCP_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp.mjs');
const KEY = 'ef'.repeat(32);

function rpcSession() {
  return new Promise(async (resolve, reject) => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-mcp-test-'));
    const child = spawn(process.execPath, [MCP_PATH], {
      env: {
        ...process.env,
        DIRGHA_INTEGRATIONS_KEY: KEY,
        DIRGHA_INTEGRATIONS_DATA: join(dir, 'store.json'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = [];
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    const waitFor = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = responses.find(predicate);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('timed out waiting for MCP response');
    };
    resolve({ child, send, waitFor, responses });
  });
}

describe('mcp approval gate', () => {
  function fakeGateway() {
    const seen = [];
    return {
      seen,
      listProviders: () => [],
      searchTools: () => [],
      getToolSchemas: () => [],
      listConnections: async () => [],
      executeTool: async (args) => {
        seen.push(args);
        return { ok: true, status: 200, data: {} };
      },
    };
  }
  const call = (handle, args) =>
    handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'integrations.execute_tool', arguments: args } });

  test('model-supplied approved:true is not enough when an approval token is configured', async () => {
    const gateway = fakeGateway();
    const handle = createMcpHandler(gateway, { approvalToken: 'human-token-999' });
    await call(handle, { providerId: 'github', toolId: 'issues.create', connectionId: 'c1', approved: true });
    assert.equal(gateway.seen[0].approved, false);
    await call(handle, { providerId: 'github', toolId: 'issues.create', connectionId: 'c1', approved: true, approvalToken: 'wrong' });
    assert.equal(gateway.seen[1].approved, false);
    await call(handle, { providerId: 'github', toolId: 'issues.create', connectionId: 'c1', approved: true, approvalToken: 'human-token-999' });
    assert.equal(gateway.seen[2].approved, true);
  });

  test('without a configured token, host approval passes through unchanged', async () => {
    const gateway = fakeGateway();
    const handle = createMcpHandler(gateway);
    await call(handle, { providerId: 'github', toolId: 'issues.create', connectionId: 'c1', approved: true });
    assert.equal(gateway.seen[0].approved, true);
  });

  test('four-eyes: valid signed distinct-approver record forwards approved with identities intact', async () => {
    const key = 'mcp-test-approval-key';
    const approval = signApproval({
      approverId: 'human-1', agentId: 'agent-1', providerId: 'stripe', toolId: 'payment_links.create',
      connectionId: 'c1', amount: 60, timestamp: new Date().toISOString(),
    }, key);
    const gateway = fakeGateway();
    const handle = createMcpHandler(gateway, { approvalKey: key });
    await call(handle, {
      providerId: 'stripe', toolId: 'payment_links.create', connectionId: 'c1',
      agentId: 'agent-1', amount: 60, approval,
    });
    assert.equal(gateway.seen[0].approved, true);
    assert.equal(gateway.seen[0].agentId, 'agent-1');
    assert.equal(gateway.seen[0].approval.approverId, 'human-1');
  });

  test('four-eyes: self-approval and expired records do not forward approved', async () => {
    const key = 'mcp-test-approval-key';
    const base = { providerId: 'stripe', toolId: 'payment_links.create', connectionId: 'c1', agentId: 'agent-1', amount: 60 };
    const selfApproval = signApproval({
      approverId: 'agent-1', agentId: 'agent-1', providerId: 'stripe', toolId: 'payment_links.create',
      connectionId: 'c1', amount: 60, timestamp: new Date().toISOString(),
    }, key);
    const expired = signApproval({
      approverId: 'human-1', agentId: 'agent-1', providerId: 'stripe', toolId: 'payment_links.create',
      connectionId: 'c1', amount: 60, timestamp: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    }, key);
    const gateway = fakeGateway();
    const handle = createMcpHandler(gateway, { approvalKey: key });
    await call(handle, { ...base, approval: selfApproval });
    assert.equal(gateway.seen[0].approved, false);
    await call(handle, { ...base, approval: expired });
    assert.equal(gateway.seen[1].approved, false);
  });
});

describe('mcp stdio server', () => {
  test('initialize, tools/list, search and connections round-trip', async () => {
    const { child, send, waitFor } = await rpcSession();
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
      const init = await waitFor((r) => r.id === 1);
      assert.equal(init.result.serverInfo.name, 'dirgha-integrations');
      assert.equal(init.result.protocolVersion, '2025-03-26');

      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const tools = await waitFor((r) => r.id === 2);
      const names = tools.result.tools.map((t) => t.name);
      assert.ok(names.includes('integrations.execute_tool'));
      assert.ok(names.includes('integrations.search_tools'));
      assert.equal(names.length, 5);

      send({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'integrations.search_tools', arguments: { query: 'send email' } },
      });
      const call = await waitFor((r) => r.id === 3);
      const parsed = JSON.parse(call.result.content[0].text);
      assert.ok(parsed.results.some((r) => r.providerId === 'gmail'));

      send({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'integrations.list_connections', arguments: {} },
      });
      const conns = await waitFor((r) => r.id === 4);
      assert.deepEqual(JSON.parse(conns.result.content[0].text).connections, []);

      send({ jsonrpc: '2.0', id: 5, method: 'nope/nope' });
      const unknown = await waitFor((r) => r.id === 5);
      assert.equal(unknown.error.code, -32601);
    } finally {
      child.kill();
    }
  });
});
