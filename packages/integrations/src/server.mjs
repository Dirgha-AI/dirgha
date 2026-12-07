#!/usr/bin/env node
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRuntime } from './runtime.mjs';
import { tokenMatches } from './vault.mjs';
import { verifyChain } from './audit.mjs';
import { GatewayError } from './gateway.mjs';

/**
 * HTTP API. Public (no credential surface): /health, /providers, /tools/search.
 * Everything else requires `Authorization: Bearer <DIRGHA_INTEGRATIONS_TOKEN>`.
 * If the token is unset the protected routes fail closed with 503 — an
 * unconfigured gateway must never become an open proxy.
 *
 * Upstream provider errors are returned inside the envelope
 * ({ok:false,status,data}) with HTTP 200 so agents branch on `ok`, while
 * gateway errors (policy, validation, not found) use real status codes.
 */
const MAX_BODY = 1_000_000;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function fail(res, err) {
  if (err instanceof GatewayError) {
    return sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message } });
  }
  return sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: String(err?.message ?? err) } });
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) {
      const err = new GatewayError('request body too large', 'TOO_LARGE', 413);
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new GatewayError('request body must be valid JSON', 'VALIDATION', 400);
  }
}

export function createHttpServer({ gateway, store, catalog, gatewayToken }) {
  const isAuthed = (req) => {
    if (!gatewayToken) return false;
    const header = req.headers.authorization ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    return tokenMatches(provided, gatewayToken);
  };
  const requireAuth = (req, res) => {
    if (!gatewayToken) {
      sendJson(res, 503, { ok: false, error: { code: 'GATEWAY_UNCONFIGURED', message: 'DIRGHA_INTEGRATIONS_TOKEN is not set' } });
      return false;
    }
    if (!isAuthed(req)) {
      sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'valid bearer token required' } });
      return false;
    }
    return true;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, status: 'ok', providers: catalog.providers.length, tools: catalog.toolCount() });
      }
      if (req.method === 'GET' && path === '/providers') {
        return sendJson(res, 200, { ok: true, providers: gateway.listProviders() });
      }
      const providerMatch = path.match(/^\/providers\/([^/]+)$/);
      if (req.method === 'GET' && providerMatch) {
        return sendJson(res, 200, { ok: true, provider: gateway.getProvider(providerMatch[1]) });
      }
      if (req.method === 'GET' && path === '/tools/search') {
        const results = gateway.searchTools(url.searchParams.get('q') ?? '', {
          access: url.searchParams.get('access') ?? undefined,
          category: url.searchParams.get('category') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? 20) || 20,
        });
        return sendJson(res, 200, { ok: true, results });
      }
      if (req.method === 'GET' && path === '/tools/schemas') {
        return sendJson(res, 200, { ok: true, schemas: gateway.getToolSchemas(url.searchParams.get('provider') ?? undefined) });
      }

      if (path.startsWith('/connections') || path.startsWith('/execute') || path.startsWith('/audit') || path.startsWith('/oauth')) {
        if (!requireAuth(req, res)) return undefined;
      }

      if (req.method === 'POST' && path === '/connections') {
        const body = await readJson(req);
        const conn = await gateway.createConnection(body);
        return sendJson(res, 201, { ok: true, connection: conn });
      }
      if (req.method === 'GET' && path === '/connections') {
        return sendJson(res, 200, { ok: true, connections: await gateway.listConnections(url.searchParams.get('provider') ?? undefined) });
      }
      const revokeMatch = path.match(/^\/connections\/([^/]+)$/);
      if (req.method === 'DELETE' && revokeMatch) {
        return sendJson(res, 200, { ok: true, connection: await gateway.revokeConnection(revokeMatch[1]) });
      }
      if (req.method === 'GET' && path === '/oauth/authorize-url') {
        const authorizeUrl = gateway.buildAuthorizeUrl(url.searchParams.get('provider'), {
          clientId: url.searchParams.get('client_id') ?? undefined,
          redirectUri: url.searchParams.get('redirect_uri') ?? undefined,
          state: url.searchParams.get('state') ?? undefined,
        });
        return sendJson(res, 200, { ok: true, authorizeUrl });
      }
      if (req.method === 'POST' && path === '/oauth/exchange') {
        const body = await readJson(req);
        const conn = await gateway.exchangeOAuthCode(body);
        return sendJson(res, 201, { ok: true, connection: conn });
      }
      if (req.method === 'POST' && path === '/execute') {
        const body = await readJson(req);
        const result = await gateway.executeTool(body);
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'GET' && path === '/audit/settlements') {
        const paymentId = url.searchParams.get('paymentId');
        const settlements = paymentId
          ? await gateway.getSettlementByPaymentId(paymentId)
          : await gateway.listSettlements();
        return sendJson(res, 200, { ok: true, settlements });
      }
      if (req.method === 'GET' && path === '/audit') {
        return sendJson(res, 200, { ok: true, entries: await store.listAudit() });
      }
      if (req.method === 'GET' && path === '/audit/verify') {
        return sendJson(res, 200, { ok: true, verification: verifyChain(await store.listAudit()) });
      }

      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `no route for ${req.method} ${path}` } });
    } catch (err) {
      return fail(res, err);
    }
  });
  return server;
}

/** Bind host: loopback by default; HOST env opts into a wider bind (SEC-GAP-1). */
export function resolveBindHost(env = process.env) {
  return typeof env.HOST === 'string' && env.HOST.length > 0 ? env.HOST : '127.0.0.1';
}

async function main() {
  const port = Number(process.env.PORT ?? 8787);
  const host = resolveBindHost();
  const dataFile = process.env.DIRGHA_INTEGRATIONS_DATA ?? join(process.cwd(), 'data', 'store.json');
  const runtime = await createRuntime({ dataFile });
  const server = createHttpServer({
    ...runtime,
    gatewayToken: process.env.DIRGHA_INTEGRATIONS_TOKEN ?? '',
  });
  server.listen(port, host, () => {
    process.stderr.write(`dirgha-integrations listening on ${host}:${port} (${runtime.catalog.providers.length} providers, ${runtime.catalog.toolCount()} tools)\n`);
  });
}

if (process.argv[1] && process.argv[1].replaceAll('\\', '/').endsWith('server.mjs')) {
  main().catch((err) => {
    process.stderr.write(`fatal: ${err.message}\n`);
    process.exit(1);
  });
}
