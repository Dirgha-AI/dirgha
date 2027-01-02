/**
 * WP-C3 gateway integration tests: real startGatewayServer + real local
 * upstream HTTP server + real temp SQLite BudgetStore (zero mocks, WP-00).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { hashGatewayToken, type GatewayKeyConfig } from '../keyAuth.js';
import { startGatewayServer } from '../server.js';
import { BudgetStore } from '../observability/budgetStore.js';

const servers: http.Server[] = [];
const savedOpenAiKey = process.env.OPENAI_API_KEY;
const dirs: string[] = [];

function tempDir(prefix = 'dirgha-wp-c3-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  if (!server.listening) await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

async function startUpstream(opts: { delayMs?: number; status?: number } = {}): Promise<{ url: string; hits: () => number }> {
  let count = 0;
  const server = http.createServer((req, res) => {
    count += 1;
    req.resume();
    req.on('end', () => {
      const reply = () => {
        if (opts.status && opts.status >= 400) {
          res.writeHead(opts.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream failure' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: `chatcmpl-${count}`,
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
      };
      if (opts.delayMs) setTimeout(reply, opts.delayMs);
      else reply();
    });
  });
  server.listen(0, '127.0.0.1');
  const url = await listen(server);
  return { url, hits: () => count };
}

function postChat(
  baseUrl: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = { model: 'gpt-4o-mini', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/v1/chat/completions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)), ...headers } },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { out += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

afterEach(async () => {
  if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenAiKey;
  for (const server of servers.splice(0)) {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('WP-C3 gateway durable budgets + multi-key auth integration', () => {
  const setUpstreamKey = () => { process.env.OPENAI_API_KEY = 'sk-local-test-key'; };
  const keys: GatewayKeyConfig[] = [
    { key_id: 'key-a', sha256_token_hash: hashGatewayToken('secret-a'), tenant_id: 'tenant-a', limits: { requests: 2, windowMs: 60_000, usdBudget: 1.0 } },
    { key_id: 'key-b', sha256_token_hash: hashGatewayToken('secret-b'), tenant_id: 'tenant-b', limits: { requests: 4, windowMs: 60_000, usdBudget: 1.0 } },
  ];

  it('binds tenant_id from the verified key (ignoring x-dirgha-tenant spoof) and denies unknown-priced models fail-closed', async () => {
    setUpstreamKey();
    const dir = tempDir();
    const dbPath = path.join(dir, 'budget.sqlite');
    const upstream = await startUpstream();
    const gwUrl = await listen(startGatewayServer({
      port: 0,
      cwd: dir,
      openaiBaseUrl: upstream.url,
      allowPrivateUpstream: true,
      keys,
      budgetDbPath: dbPath,
      priceTable: { 'gpt-4o-mini': { inputUsdPer1m: 0.15, outputUsdPer1m: 0.6 } },
    }));

    // Spoofing x-dirgha-tenant: tenant-b with key-a still charges tenant-a (cap 2)
    const r1 = await postChat(gwUrl, { Authorization: 'Bearer secret-a', 'x-dirgha-tenant': 'tenant-b' });
    const r2 = await postChat(gwUrl, { Authorization: 'Bearer secret-a', 'x-dirgha-tenant': 'tenant-b' });
    const r3 = await postChat(gwUrl, { Authorization: 'Bearer secret-a', 'x-dirgha-tenant': 'tenant-b' });
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 429]);

    // Unpriced model on usdBudget-capped tenant-b fails closed (429) without hitting upstream
    const hitsBefore = upstream.hits();
    const unpriced = await postChat(
      gwUrl,
      { Authorization: 'Bearer secret-b' },
      { model: 'unpriced-model-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(unpriced.status).toBe(429);
    expect(upstream.hits()).toBe(hitsBefore);

    // Priced request on tenant-b still succeeds (tenant-a spoof did not touch tenant-b)
    const rb = await postChat(gwUrl, { Authorization: 'Bearer secret-b' });
    expect(rb.status).toBe(200);
  });

  it('prevents concurrent reserve/settle overshoot and preserves budget spend across a gateway restart', async () => {
    setUpstreamKey();
    const dir = tempDir();
    const dbPath = path.join(dir, 'budget.sqlite');
    const upstream = await startUpstream({ delayMs: 40 });
    const gw1 = startGatewayServer({
      port: 0,
      cwd: dir,
      openaiBaseUrl: upstream.url,
      allowPrivateUpstream: true,
      keys,
      budgetDbPath: dbPath,
      priceTable: { 'gpt-4o-mini': { inputUsdPer1m: 0.15, outputUsdPer1m: 0.6 } },
    });
    const gw1Url = await listen(gw1);

    // Fire 10 concurrent requests for tenant-b (cap = 4)
    const results = await Promise.all(
      Array.from({ length: 10 }, () => postChat(gw1Url, { Authorization: 'Bearer secret-b' })),
    );
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses.filter((s) => s === 200)).toHaveLength(4);
    expect(statuses.filter((s) => s === 429)).toHaveLength(6);

    // Close server 1 and start server 2 on the exact same SQLite budgetDbPath
    gw1.close();
    await once(gw1, 'close');
    servers.splice(servers.indexOf(gw1), 1);

    const gw2Url = await listen(startGatewayServer({
      port: 0,
      cwd: dir,
      openaiBaseUrl: upstream.url,
      allowPrivateUpstream: true,
      keys,
      budgetDbPath: dbPath,
      priceTable: { 'gpt-4o-mini': { inputUsdPer1m: 0.15, outputUsdPer1m: 0.6 } },
    }));
    const afterRestart = await postChat(gw2Url, { Authorization: 'Bearer secret-b' });
    expect(afterRestart.status).toBe(429);

    // Upstream 500 error settles reservation with abort estimate (never zero)
    const failingUpstream = await startUpstream({ status: 500 });
    const failDb = path.join(dir, 'abort-budget.sqlite');
    const gw3 = startGatewayServer({
      port: 0,
      cwd: dir,
      openaiBaseUrl: failingUpstream.url,
      allowPrivateUpstream: true,
      keys,
      budgetDbPath: failDb,
      priceTable: { 'gpt-4o-mini': { inputUsdPer1m: 0.15, outputUsdPer1m: 0.6 } },
    });
    const gw3Url = await listen(gw3);
    const failed = await postChat(gw3Url, { Authorization: 'Bearer secret-a' });
    expect(failed.status).toBe(502);
    gw3.close();
    await once(gw3, 'close');
    servers.splice(servers.indexOf(gw3), 1);

    const inspector = BudgetStore.open({
      path: failDb,
      policy: { tenants: { 'tenant-a': keys[0]!.limits! }, unknownTenant: 'deny' },
    });
    try {
      const usage = inspector.usage('tenant-a');
      expect(usage?.requests).toBe(1);
      expect(usage?.costUsd).toBeGreaterThan(0);
    } finally {
      inspector.close();
    }
  });
});
