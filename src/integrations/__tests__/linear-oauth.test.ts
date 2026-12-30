import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  LINEAR_APP_SCHEMA,
  LINEAR_APP_SCOPES,
  createLinearAppAuthorization,
  createLinearAppManifest,
  exchangeLinearAppAuthorization,
  linearAppCreationUrl,
  parseLinearAppScopes,
  parseLinearOAuthCallback,
  readLinearAppAccessToken,
  saveLinearAppToken,
  validateLinearAppManifest,
  type LinearAppManifest,
  type LinearAppOAuthTransaction,
  type LinearAppToken,
} from '../linear-oauth.js';

const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const STATE = '0123456789abcdef';
const transaction: LinearAppOAuthTransaction = {
  clientId: 'client-id',
  redirectUri: 'https://dirgha.example/oauth/linear/callback',
  scopes: [...LINEAR_APP_SCOPES],
  state: STATE,
  codeVerifier: VERIFIER,
};

function manifest(): LinearAppManifest {
  return createLinearAppManifest({
    name: 'Dirgha Agent',
    developer: 'Dirgha AI',
    developerUrl: 'https://dirgha.example',
    redirectUri: transaction.redirectUri,
    webhookUrl: 'https://dirgha.example/linear/webhook',
  });
}

describe('Linear OAuth application manifests', () => {
  it('matches the published schema shape and includes the agent webhook resource', () => {
    const built = manifest();
    expect(built).toEqual({
      $schema: LINEAR_APP_SCHEMA,
      schemaVersion: '1.0.0',
      distribution: 'private',
      developer: { name: 'Dirgha AI' },
      oauth: {
        client_name: 'Dirgha Agent',
        client_uri: 'https://dirgha.example',
        redirect_uris: [transaction.redirectUri],
        grant_types: ['authorization_code'],
      },
      webhook: {
        enabled: true,
        url: 'https://dirgha.example/linear/webhook',
        resourceTypes: ['AgentSessionEvent'],
      },
    });
    const url = new URL(linearAppCreationUrl(built));
    expect(url.origin + url.pathname).toBe('https://linear.app/settings/api/applications/new');
    expect(validateLinearAppManifest(JSON.parse(url.searchParams.get('manifest')!))).toEqual(built);
  });

  it('enforces public application callback rules while permitting private loopback', () => {
    const built = createLinearAppManifest({
      name: 'Dirgha Agent', developer: 'Dirgha AI', developerUrl: 'https://dirgha.example',
      redirectUri: 'http://127.0.0.1:3456/callback',
    });
    expect(built.distribution).toBe('private');
    expect(() => createLinearAppManifest({
      name: 'Dirgha Agent', developer: 'Dirgha AI', developerUrl: 'https://dirgha.example',
      redirectUri: 'http://127.0.0.1:3456/callback', distribution: 'public',
    })).toThrow(/public app callbacks/);
    expect(validateLinearAppManifest({
      $schema: LINEAR_APP_SCHEMA, schemaVersion: '1.0.0', distribution: 'public',
      developer: { name: 'Bug Reporter Corp' },
      oauth: {
        client_name: 'Bug Reporter', client_uri: 'https://bugreporter.example/linear-app',
        redirect_uris: ['https://bugreporter.example/callback'], grant_types: ['authorization_code'],
      },
    })).toMatchObject({ distribution: 'public', oauth: { client_name: 'Bug Reporter' } });
  });

  it.each([
    ['schema', (value: any) => { value.$schema = 'https://evil.example/schema.json'; }, /schemaVersion/],
    ['version', (value: any) => { value.schemaVersion = '0.1.0'; }, /schemaVersion/],
    ['extra field', (value: any) => { value.description = 'Unsupported by the official schema.'; }, /Unknown manifest.description/],
    ['insecure redirect', (value: any) => { value.oauth.redirect_uris = ['https://user:pass@example.test/cb']; }, /credentials/],
    ['reserved name', (value: any) => { value.oauth.client_name = 'Linear Agent'; }, /must not contain Linear/],
    ['bad grant', (value: any) => { value.oauth.grant_types = ['client_credentials']; }, /authorization_code/],
    ['unknown event', (value: any) => { value.webhook.resourceTypes = ['UnknownEvent']; }, /unsupported event type/],
    ['missing event', (value: any) => { delete value.webhook.resourceTypes; }, /non-empty array/],
  ])('rejects a malformed %s rather than generating a partial success', (_name, mutate, error) => {
    const value = manifest() as any;
    mutate(value);
    expect(() => validateLinearAppManifest(value)).toThrow(error);
  });

  it('accepts a loopback OAuth redirect for local development but not an insecure remote one', () => {
    expect(createLinearAppAuthorization({ clientId: 'id', redirectUri: 'http://127.0.0.1:3456/callback' }).redirectUri)
      .toBe('http://127.0.0.1:3456/callback');
    expect(() => createLinearAppAuthorization({ clientId: 'id', redirectUri: 'http://example.test/callback' }))
      .toThrow(/HTTPS/);
  });
});

describe('app-actor authorization and PKCE', () => {
  it('uses actor=app, S256 and both application scopes with the RFC 7636 vector', () => {
    const authorization = createLinearAppAuthorization({
      ...transaction,
      randomBytes: () => { throw new Error('explicit test values must make entropy unnecessary'); },
    });
    const url = new URL(authorization.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://linear.app/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: transaction.clientId,
      redirect_uri: transaction.redirectUri,
      response_type: 'code',
      scope: 'app:assignable,app:mentionable',
      state: STATE,
      actor: 'app',
      prompt: 'consent',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    expect(url.searchParams.has('nonce')).toBe(false);
    expect(authorization.codeChallenge).toBe(CHALLENGE);
  });

  it('generates independent state and a verifier when not explicitly supplied', () => {
    const made = createLinearAppAuthorization({ clientId: 'id', redirectUri: transaction.redirectUri });
    expect(made.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.authorizationUrl).not.toContain(made.codeVerifier);
  });

  it('validates scope and PKCE inputs instead of silently fixing them', () => {
    expect(() => createLinearAppAuthorization({ ...transaction, scopes: 'app:assignable app:mentionable' })).not.toThrow();
    expect(() => createLinearAppAuthorization({ ...transaction, scopes: 'app:everything' })).toThrow(/Unsupported/);
    expect(() => createLinearAppAuthorization({ ...transaction, codeVerifier: 'short' })).toThrow(/RFC 7636/);
    expect(() => parseLinearAppScopes('app:assignable,app:assignable')).toThrow(/duplicates/);
  });

  it.each([
    ['missing state', `https://dirgha.example/oauth/linear/callback?code=code`, /code and state/],
    ['wrong state', `https://dirgha.example/oauth/linear/callback?code=code&state=9876543210fedcba`, /state mismatch/],
    ['duplicate code', `https://dirgha.example/oauth/linear/callback?code=code&code=other&state=${STATE}`, /exactly one/],
    ['duplicate state', `https://dirgha.example/oauth/linear/callback?code=code&state=${STATE}&state=${STATE}`, /exactly one/],
    ['wrong redirect', `https://dirgha.example/other?code=code&state=${STATE}`, /registered redirect URI/],
    ['provider error', `https://dirgha.example/oauth/linear/callback?error=access_denied&state=${STATE}`, /access_denied/],
  ])('rejects callback %s', (_name, url, error) => {
    expect(() => parseLinearOAuthCallback(url, transaction)).toThrow(error);
  });
});

describe('app-actor token exchange', () => {
  const callbackUrl = `${transaction.redirectUri}?code=authorization-code&state=${STATE}`;
  const now = new Date('2026-12-30T00:00:00.000Z');

  it('posts a checked authorization-code exchange and returns a typed app token', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'real-provider-token-from-fixture',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'app:assignable,app:mentionable',
      actor: 'app',
      refresh_token: 'refresh-token-from-fixture',
    }), { status: 200 }));
    const token = await exchangeLinearAppAuthorization({
      transaction, callbackUrl, clientSecret: 'optional-server-client-secret', fetchImpl, now: () => now,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://oauth.api.linear.app/oauth/token');
    expect(request?.method).toBe('POST');
    expect(request?.redirect).toBe('error');
    const body = new URLSearchParams(request?.body as string);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: transaction.clientId,
      redirect_uri: transaction.redirectUri,
      code: 'authorization-code',
      code_verifier: VERIFIER,
      actor: 'app',
      client_secret: 'optional-server-client-secret',
    });
    expect(token).toEqual({
      accessToken: 'real-provider-token-from-fixture',
      tokenType: 'Bearer',
      scope: 'app:assignable,app:mentionable',
      actor: 'app',
      obtainedAt: now.toISOString(),
      expiresAt: '2026-12-30T01:00:00.000Z',
      refreshToken: 'refresh-token-from-fixture',
    });
  });

  it('checks state before making any token request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(exchangeLinearAppAuthorization({
      transaction, callbackUrl: `${transaction.redirectUri}?code=stolen-code&state=9876543210fedcba`, fetchImpl,
    })).rejects.toThrow(/state mismatch/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'HTTP error', response: new Response(JSON.stringify({ error: 'invalid_grant', access_token: 'do-not-return' }), { status: 400 }), error: /invalid_grant/ },
    { name: 'malformed JSON', response: new Response('<html>error</html>', { status: 502 }), error: /non-JSON.*502/ },
    { name: 'wrong token type', response: new Response(JSON.stringify({ access_token: 'secret', token_type: 'MAC' }), { status: 200 }), error: /Bearer/ },
    { name: 'missing access token', response: new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 }), error: /access_token/ },
    { name: 'wrong actor', response: new Response(JSON.stringify({ access_token: 'secret', token_type: 'Bearer', actor: 'user' }), { status: 200 }), error: /actor=app/ },
    { name: 'non-string scope', response: new Response(JSON.stringify({ access_token: 'secret', token_type: 'Bearer', scope: null }), { status: 200 }), error: /invalid scope/ },
    { name: 'scope escalation', response: new Response(JSON.stringify({ access_token: 'secret', token_type: 'Bearer', scope: 'admin' }), { status: 200 }), error: /unrequested scope/ },
    { name: 'invalid expiry', response: new Response(JSON.stringify({ access_token: 'secret', token_type: 'Bearer', expires_in: -1 }), { status: 200 }), error: /expires_in/ },
  ])('fails closed on $name', async ({ response, error }) => {
    await expect(exchangeLinearAppAuthorization({ transaction, callbackUrl, fetchImpl: async () => response }))
      .rejects.toThrow(error);
  });

  it('surfaces transport failure without an invented token', async () => {
    await expect(exchangeLinearAppAuthorization({
      transaction, callbackUrl, fetchImpl: async () => { throw new Error('offline'); },
    })).rejects.toThrow(/token exchange failed: offline/);
  });
});

describe('private token storage', () => {
  const token: LinearAppToken = {
    accessToken: 'fixture-access-token', tokenType: 'Bearer', scope: LINEAR_APP_SCOPES.join(','),
    actor: 'app', obtainedAt: '2026-12-30T00:00:00.000Z', expiresAt: '2026-12-30T01:00:00.000Z',
  };

  it('round-trips an app token without putting it in the success log', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'linear-oauth-'));
    const path = join(dir, 'nested', 'token.json');
    await saveLinearAppToken(path, token);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    expect(stored).toMatchObject({ actor: 'app', token_type: 'Bearer', access_token: token.accessToken });
    await expect(readLinearAppAccessToken(path, new Date('2026-12-30T00:30:00Z'))).resolves.toBe(token.accessToken);
  });

  it('refuses expired, insecure, invalid, and missing token files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'linear-oauth-'));
    const path = join(dir, 'token.json');
    await saveLinearAppToken(path, token);
    await expect(readLinearAppAccessToken(path, new Date('2026-12-30T02:00:00Z'))).rejects.toThrow(/expired/);
    if (process.platform !== 'win32') {
      await chmod(path, 0o644);
      await expect(readLinearAppAccessToken(path)).rejects.toThrow(/group or other/);
      await chmod(path, 0o600);
    }
    await saveLinearAppToken(path, { ...token, actor: 'user' as 'app' });
    await expect(readLinearAppAccessToken(path)).rejects.toThrow(/actor=app/);
    await expect(readLinearAppAccessToken(join(dir, 'missing.json'))).rejects.toThrow(/Cannot read/);
    await writeFile(path, 'not-json-secret-access-token');
    await expect(readLinearAppAccessToken(path)).rejects.toThrow(/^Cannot read Linear OAuth token file .* no credentials were loaded\.$/);
    await expect(readLinearAppAccessToken(path)).rejects.not.toThrow(/secret-access-token/);
  });
});
