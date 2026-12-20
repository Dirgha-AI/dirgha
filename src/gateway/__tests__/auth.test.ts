import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { headerValue, presentedToken, tokensMatch } from '../auth.js';
import { startGatewayServer } from '../server.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];
const originalToken = process.env.DIRGHA_GATEWAY_TOKEN;
const originalKey = process.env.DIRGHA_GATEWAY_KEY;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dirgha-gateway-auth-'));
  tempDirs.push(dir);
  return dir;
}

function getWithHeaders(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(`${url}/health`, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    request.on('error', reject);
  });
}

async function startTestGateway(options: Parameters<typeof startGatewayServer>[0]): Promise<string> {
  const server = startGatewayServer(options);
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

beforeEach(() => {
  delete process.env.DIRGHA_GATEWAY_TOKEN;
  delete process.env.DIRGHA_GATEWAY_KEY;
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (originalToken === undefined) delete process.env.DIRGHA_GATEWAY_TOKEN;
  else process.env.DIRGHA_GATEWAY_TOKEN = originalToken;
  if (originalKey === undefined) delete process.env.DIRGHA_GATEWAY_KEY;
  else process.env.DIRGHA_GATEWAY_KEY = originalKey;
});

describe('gateway token comparison', () => {
  it('matches only the exact secret', () => {
    expect(tokensMatch('secret-token', 'secret-token')).toBe(true);
    expect(tokensMatch('secret-tokeX', 'secret-token')).toBe(false);
    expect(tokensMatch('short', 'secret-token')).toBe(false);
    expect(tokensMatch('', 'secret-token')).toBe(false);
    expect(tokensMatch(undefined, 'secret-token')).toBe(false);
    expect(tokensMatch('secret-token', '')).toBe(false);
  });

  it('extracts a bearer or x-api-key token', () => {
    expect(presentedToken({ authorization: 'Bearer abc' })).toBe('abc');
    expect(presentedToken({ authorization: 'bearer abc' })).toBe('abc');
    expect(presentedToken({ 'x-api-key': 'xyz' })).toBe('xyz');
    expect(presentedToken({ authorization: 'Bearer abc', 'x-api-key': 'xyz' })).toBe('abc');
    expect(presentedToken({})).toBe('');
    expect(headerValue(['first', 'second'])).toBe('first');
    expect(headerValue(undefined)).toBe('');
  });
});

describe('gateway bind authentication', () => {
  it('refuses a non-loopback bind without a token', () => {
    expect(() =>
      startGatewayServer({ port: 0, host: '0.0.0.0', cwd: makeTempDir() }),
    ).toThrow(/Non-loopback Gateway binds require/);
  });

  it('allows a non-loopback bind with a token and rejects unauthenticated calls', async () => {
    const url = await startTestGateway({
      port: 0,
      host: '0.0.0.0',
      cwd: makeTempDir(),
      authToken: 'test-gateway-token',
      allowedHosts: ['127.0.0.1'],
    });

    expect((await getWithHeaders(url, { Host: '127.0.0.1' })).status).toBe(401);
    expect(
      (await getWithHeaders(url, { Host: '127.0.0.1', Authorization: 'Bearer wrong' })).status,
    ).toBe(401);
    const bearer = await getWithHeaders(url, {
      Host: '127.0.0.1',
      Authorization: 'Bearer test-gateway-token',
    });
    expect(bearer.status).toBe(200);
    expect(JSON.parse(bearer.body).auth_required).toBe(true);

    const apiKey = await getWithHeaders(url, { Host: '127.0.0.1', 'x-api-key': 'test-gateway-token' });
    expect(apiKey.status).toBe(200);
  });

  it('allows a loopback bind without a token', async () => {
    const url = await startTestGateway({ port: 0, cwd: makeTempDir() });
    const response = await getWithHeaders(url, { Host: '127.0.0.1' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).auth_required).toBe(false);
  });

  it('never writes the token to console output', async () => {
    const writes: string[] = [];
    const capture = (...args: unknown[]): void => {
      writes.push(args.map((arg) => String(arg)).join(' '));
    };
    const log = vi.spyOn(console, 'log').mockImplementation(capture);
    const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
    const error = vi.spyOn(console, 'error').mockImplementation(capture);
    try {
      const url = await startTestGateway({
        port: 0,
        host: '0.0.0.0',
        cwd: makeTempDir(),
        authToken: 'super-secret-token-value',
        allowedHosts: ['127.0.0.1'],
      });
      await getWithHeaders(url, { Host: '127.0.0.1' });
      await getWithHeaders(url, {
        Host: '127.0.0.1',
        Authorization: 'Bearer super-secret-token-value',
      });
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
    expect(writes.join('\n')).not.toContain('super-secret-token-value');
  });
});
