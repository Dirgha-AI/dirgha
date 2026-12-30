import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLinearAppOAuthTransaction } from '../../../integrations/linear-oauth.js';
import { createLinearAgentSubcommand } from '../linear-agent.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() { return out.join(''); },
    get stderr() { return err.join(''); },
    restore() { outSpy.mockRestore(); errSpy.mockRestore(); },
  };
}

const START = [
  'auth', 'start', '--client-id', 'client-id',
  '--client-uri', 'https://dirgha.example',
  '--redirect-uri', 'https://dirgha.example/oauth/callback',
  '--client-name', 'Dirgha Test App', '--developer-name', 'Dirgha AI',
  '--webhook-url', 'https://dirgha.example/linear/webhook',
];

describe('dirgha linear-agent auth', () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;
  let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-linear-oauth-cli-'));
    output = captureOutput();
    fetchImpl = vi.fn<typeof fetch>();
  });

  afterEach(async () => {
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('dry run prints exact app-actor authorization, scopes and manifest with no side effects', async () => {
    const stateFile = join(dir, 'never-created-state.json');
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    expect(await sub.run([...START, '--state-file', stateFile, '--dry-run', '--json'], {})).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      actor: 'app', dryRun: true, registered: false, installed: false,
      scopes: ['app:assignable', 'app:mentionable'],
    });
    const authorization = new URL(result.data.authorizationUrl);
    expect(authorization.searchParams.get('actor')).toBe('app');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.get('scope')).toBe('app:assignable,app:mentionable');
    expect(result.data.manifest.$schema).toContain('linear.app/.well-known/');
    expect(result.data.manifest.schemaVersion).toBe('1.0.0');
    expect(result.data.manifest.webhook).toEqual({
      enabled: true, url: 'https://dirgha.example/linear/webhook', resourceTypes: ['AgentSessionEvent'],
    });
    expect(validateCreationManifest(result.data.appCreationUrl)).toEqual(result.data.manifest);
    await expect(access(stateFile)).rejects.toThrow(/ENOENT/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(output.stdout).not.toContain('codeVerifier');
    expect(output.stdout).not.toContain('code_verifier');
  });

  it('start saves only the private PKCE transaction for the next invocation', async () => {
    const stateFile = join(dir, 'private', 'state.json');
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    expect(await sub.run([...START, '--state-file', stateFile, '--json'], {})).toBe(0);
    const data = JSON.parse(output.stdout).data;
    const transaction = await readLinearAppOAuthTransaction(stateFile);
    expect(data.stateFile).toBe(stateFile);
    expect(new URL(data.authorizationUrl).searchParams.get('state')).toBe(transaction.state);
    expect(transaction.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(await readFile(stateFile, 'utf8')).authorizationUrl).toBeUndefined();
    if (process.platform !== 'win32') expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
    expect(output.stdout).not.toContain(transaction.codeVerifier);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects state mismatch before transport and creates no token file', async () => {
    const stateFile = join(dir, 'state.json');
    const tokenFile = join(dir, 'token.json');
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    await sub.run([...START, '--state-file', stateFile, '--json'], {});
    const code = await sub.run([
      'auth', 'exchange', '--state-file', stateFile, '--token-out', tokenFile,
      '--callback-url', 'https://dirgha.example/oauth/callback?code=interceptor-code&state=9876543210fedcba',
      '--json',
    ], {});
    expect(code).toBe(1);
    expect(output.stdout.trim().split('\n').map((line) => JSON.parse(line)).at(-1).ok).toBe(false);
    expect(output.stdout).toContain('state mismatch');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(access(tokenFile)).rejects.toThrow(/ENOENT/);
  });

  it('completes a checked exchange and never prints either credential', async () => {
    const stateFile = join(dir, 'state.json');
    const tokenFile = join(dir, 'private', 'token.json');
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({
      access_token: 'fixture-linear-access-token', token_type: 'Bearer', actor: 'app',
      refresh_token: 'fixture-linear-refresh-token', scope: 'app:assignable,app:mentionable', expires_in: 3600,
    }), { status: 200 }));
    const sub = createLinearAgentSubcommand({ env: { LINEAR_CLIENT_SECRET: 'fixture-client-secret' }, fetchImpl });
    await sub.run([...START, '--state-file', stateFile, '--json'], {});
    const transaction = await readLinearAppOAuthTransaction(stateFile);
    const callbackUrl = `https://dirgha.example/oauth/callback?code=authorization-code&state=${encodeURIComponent(transaction.state)}`;
    expect(await sub.run([
      'auth', 'exchange', '--state-file', stateFile, '--token-out', tokenFile,
      '--callback-url', callbackUrl, '--json',
    ], {})).toBe(0);
    const body = new URLSearchParams(fetchImpl.mock.calls[0][1]?.body as string);
    expect(body.get('actor')).toBe('app');
    expect(body.get('code_verifier')).toBe(transaction.codeVerifier);
    expect(body.get('client_secret')).toBe('fixture-client-secret');
    expect(body.get('code')).toBe('authorization-code');
    const stored = JSON.parse(await readFile(tokenFile, 'utf8'));
    expect(stored).toMatchObject({ access_token: 'fixture-linear-access-token', actor: 'app', token_type: 'Bearer' });
    expect(output.stdout).not.toContain(stored.access_token);
    expect(output.stdout).not.toContain(stored.refresh_token);
    expect(output.stdout).not.toContain(transaction.codeVerifier);
    if (process.platform !== 'win32') expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    const last = JSON.parse(output.stdout.trim().split('\n').at(-1)!);
    expect(last).toMatchObject({ ok: true, data: { tokenFile, actor: 'app', tokenType: 'Bearer' } });
  });

  it('uses the exchanged token file for serve and prefers an explicit environment token', async () => {
    const tokenFile = join(dir, 'token.json');
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({
      access_token: 'fixture-linear-access-token', token_type: 'Bearer', actor: 'app', expires_in: 3600,
    }), { status: 200 }));
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    await sub.run([...START, '--state-file', join(dir, 'state.json'), '--json'], {});
    const transaction = await readLinearAppOAuthTransaction(join(dir, 'state.json'));
    await sub.run([
      'auth', 'exchange', '--state-file', join(dir, 'state.json'), '--token-out', tokenFile,
      '--callback-url', `https://dirgha.example/oauth/callback?code=value&state=${transaction.state}`, '--json',
    ], {});
    const tokens: Array<string | undefined> = [];
    const serving = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: 'webhook-secret' },
      createClient(options) {
        tokens.push(options.accessToken);
        throw new Error('injected stop before opening a listener');
      },
    });
    expect(await serving.run(['serve', '--token-file', tokenFile], {})).toBe(1);
    const envPreferred = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: 'webhook-secret', LINEAR_ACCESS_TOKEN: 'shell-overrides-file' },
      createClient(options) {
        tokens.push(options.accessToken);
        throw new Error('injected stop before opening a listener');
      },
    });
    await envPreferred.run(['serve', '--token-file', tokenFile], {});
    expect(tokens).toEqual(['fixture-linear-access-token', 'shell-overrides-file']);
  });

  it('rejects missing options, unknown flags and malformed manifests without partial success', async () => {
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    expect(await sub.run(['auth', 'start', '--dry-run', '--json'], {})).toBe(1);
    expect(output.stdout).toContain('requires --client-id');
    expect(await sub.run(['auth', 'exchange', '--dry-run', '--json'], {})).toBe(1);
    expect(output.stdout).toContain('Unknown option --dry-run for auth exchange');
    expect(await sub.run(['auth', 'start', '--bogus', 'value', '--json'], {})).toBe(1);
    expect(output.stdout).toContain('Unknown option');
    expect(await sub.run([
      ...START, '--schema-version', '0.0.0', '--dry-run', '--json',
    ], {})).toBe(1);
    expect(output.stdout).toContain('schemaVersion');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

function validateCreationManifest(raw: string): unknown {
  const url = new URL(raw);
  expect(url.origin + url.pathname).toBe('https://linear.app/settings/api/applications/new');
  return JSON.parse(url.searchParams.get('manifest')!);
}
