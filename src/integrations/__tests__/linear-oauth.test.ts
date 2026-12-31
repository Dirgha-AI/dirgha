import { describe, expect, it, vi } from 'vitest';
import {
  LINEAR_AUTHORIZE_ENDPOINT,
  LINEAR_OAUTH_DEFAULT_SCOPES,
  LINEAR_TOKEN_ENDPOINT,
  LinearOAuthError,
  buildLinearAppManifest,
  buildLinearAuthorizeUrl,
  createLinearOAuthState,
  exchangeLinearCode,
  normalizeLinearOAuthScopes,
  refreshLinearToken,
  verifyLinearOAuthState,
} from '../linear-oauth.js';

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(handler: (call: RecordedCall) => Response | Promise<Response>): {
  calls: RecordedCall[];
  fetchImpl: typeof fetch;
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('buildLinearAuthorizeUrl', () => {
  it('builds an actor=app authorize URL with the default scopes', () => {
    const state = createLinearOAuthState();
    const raw = buildLinearAuthorizeUrl({
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:8787/callback',
      state,
    });
    const url = new URL(raw);
    expect(`${url.origin}${url.pathname}`).toBe(LINEAR_AUTHORIZE_ENDPOINT);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-123');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:8787/callback');
    expect(url.searchParams.get('scope')).toBe('read,write,app:assignable,app:mentionable');
    expect(url.searchParams.get('state')).toBe(state);
    expect(url.searchParams.get('actor')).toBe('app');
  });

  it('honours explicit scopes, dedupes them and keeps their order', () => {
    const raw = buildLinearAuthorizeUrl({
      clientId: 'client-123',
      redirectUri: 'https://agents.example.test/oauth/callback',
      scopes: ['app:mentionable', 'read', 'app:mentionable', 'app:assignable'],
      state: 'state-1',
      actor: 'app',
    });
    const url = new URL(raw);
    expect(url.searchParams.get('scope')).toBe('app:mentionable,read,app:assignable');
    expect(url.searchParams.get('actor')).toBe('app');
    expect(url.searchParams.get('state')).toBe('state-1');
  });

  it('validates state, scopes, client id, redirect uri and actor', () => {
    const base = {
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:8787/callback',
      state: 'state-1',
    };
    expect(() => buildLinearAuthorizeUrl({ ...base, state: '' })).toThrow(LinearOAuthError);
    expect(() => buildLinearAuthorizeUrl({ ...base, state: '   ' })).toThrow(/state/);
    expect(() => buildLinearAuthorizeUrl({ ...base, clientId: ' ' })).toThrow(/clientId/);
    expect(() => buildLinearAuthorizeUrl({ ...base, scopes: [] })).toThrow(/At least one/);
    expect(() => buildLinearAuthorizeUrl({ ...base, scopes: ['read', 'bogus:scope'] })).toThrow(
      /Unknown Linear OAuth scope/,
    );
    expect(() => buildLinearAuthorizeUrl({ ...base, redirectUri: '/relative' })).toThrow(/absolute URL/);
    expect(() => buildLinearAuthorizeUrl({ ...base, redirectUri: 'ftp://example.test/cb' })).toThrow(
      /http or https/,
    );
    expect(() => buildLinearAuthorizeUrl({ ...base, actor: 'robot' as never })).toThrow(/actor/);
  });
});

describe('normalizeLinearOAuthScopes', () => {
  it('defaults to the agent scopes and validates entries', () => {
    expect(normalizeLinearOAuthScopes()).toEqual([...LINEAR_OAUTH_DEFAULT_SCOPES]);
    expect(normalizeLinearOAuthScopes([' read ', 'write'])).toEqual(['read', 'write']);
    expect(normalizeLinearOAuthScopes(['read', 'timeSchedule:write'])).toEqual(['read', 'timeSchedule:write']);
    expect(() => normalizeLinearOAuthScopes([''])).toThrow(/must not be empty/);
    expect(() => normalizeLinearOAuthScopes(['read', 42 as unknown as string])).toThrow(/must be strings/);
    expect(() => normalizeLinearOAuthScopes(['read', 'unknown'])).toThrow(/Unknown Linear OAuth scope/);
  });
});

describe('Linear OAuth state', () => {
  it('creates URL-safe random state and verifies it timing-safely', () => {
    const first = createLinearOAuthState();
    const second = createLinearOAuthState();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
    expect(verifyLinearOAuthState(first, first)).toBe(true);
    expect(verifyLinearOAuthState(first, second)).toBe(false);
    expect(verifyLinearOAuthState(first, `${first}x`)).toBe(false);
    expect(verifyLinearOAuthState('', '')).toBe(false);
    expect(verifyLinearOAuthState(undefined, first)).toBe(false);
    expect(verifyLinearOAuthState(first, undefined)).toBe(false);
  });
});

describe('exchangeLinearCode', () => {
  it('posts the authorization code form and maps the token response', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({
        access_token: 'access-1',
        token_type: 'Bearer',
        expires_in: 31570559,
        scope: 'read write',
        refresh_token: 'refresh-1',
      }),
    );
    const token = await exchangeLinearCode({
      code: 'code-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:8787/callback',
      fetch: fetchImpl,
    });
    expect(token).toEqual({
      accessToken: 'access-1',
      tokenType: 'Bearer',
      expiresIn: 31570559,
      scope: 'read write',
      refreshToken: 'refresh-1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(LINEAR_TOKEN_ENDPOINT);
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>)['content-type']).toBe(
      'application/x-www-form-urlencoded',
    );
    const params = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(params)).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      client_id: 'client-1',
      client_secret: 'secret-1',
      redirect_uri: 'http://127.0.0.1:8787/callback',
    });
  });

  it('omits optional fields that are absent from the response', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ access_token: 'access-2', token_type: 'Bearer', scope: 'read' }),
    );
    const token = await exchangeLinearCode({
      code: 'code-2',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:8787/callback',
      fetch: fetchImpl,
    });
    expect(token).toEqual({ accessToken: 'access-2', tokenType: 'Bearer', scope: 'read' });
    expect('expiresIn' in token).toBe(false);
    expect('refreshToken' in token).toBe(false);
  });

  it('throws LinearOAuthError on non-200 responses without leaking secrets', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'invalid_grant', error_description: 'code expired' }, 400),
    );
    const error = await exchangeLinearCode({
      code: 'code-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:8787/callback',
      fetch: fetchImpl,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LinearOAuthError);
    expect(error).toMatchObject({ code: 'invalid_grant', status: 400 });
    expect((error as Error).message).toContain('HTTP 400');
    expect((error as Error).message).toContain('invalid_grant: code expired');
    expect((error as Error).message).not.toContain('secret-1');
  });

  it('reports non-JSON error bodies and network failures', async () => {
    const serverError = recordingFetch(() => new Response('upstream down', { status: 502 }));
    await expect(
      exchangeLinearCode({
        code: 'code-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        redirectUri: 'http://127.0.0.1:8787/callback',
        fetch: serverError.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'token_request_failed', status: 502 });

    const networkFetch = vi.fn(async () => {
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;
    await expect(
      exchangeLinearCode({
        code: 'code-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        redirectUri: 'http://127.0.0.1:8787/callback',
        fetch: networkFetch,
      }),
    ).rejects.toMatchObject({ code: 'network_error' });
  });

  it('throws on a missing access_token or invalid JSON response', async () => {
    const missing = recordingFetch(() => jsonResponse({ token_type: 'Bearer', scope: 'read' }));
    await expect(
      exchangeLinearCode({
        code: 'code-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        redirectUri: 'http://127.0.0.1:8787/callback',
        fetch: missing.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'missing_access_token', status: 200 });

    const invalidJson = recordingFetch(() => new Response('<html>nope</html>', { status: 200 }));
    await expect(
      exchangeLinearCode({
        code: 'code-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        redirectUri: 'http://127.0.0.1:8787/callback',
        fetch: invalidJson.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'invalid_response', status: 200 });
  });

  it('validates inputs before calling fetch', async () => {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ access_token: 'x' }));
    const base = {
      code: 'code-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:8787/callback',
      fetch: fetchImpl,
    };
    await expect(exchangeLinearCode({ ...base, code: '' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(exchangeLinearCode({ ...base, clientId: ' ' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(exchangeLinearCode({ ...base, clientSecret: '' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(exchangeLinearCode({ ...base, redirectUri: 'relative' })).rejects.toMatchObject({
      code: 'invalid_redirect_uri',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('refreshLinearToken', () => {
  it('posts grant_type=refresh_token and returns the refreshed tokens', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({
        access_token: 'access-new',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read write',
        refresh_token: 'refresh-new',
      }),
    );
    const token = await refreshLinearToken({
      refreshToken: 'refresh-old',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      fetch: fetchImpl,
    });
    expect(token).toEqual({
      accessToken: 'access-new',
      tokenType: 'Bearer',
      expiresIn: 3600,
      scope: 'read write',
      refreshToken: 'refresh-new',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(LINEAR_TOKEN_ENDPOINT);
    const params = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(params)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-old',
      client_id: 'client-1',
      client_secret: 'secret-1',
    });
  });

  it('rejects an empty refresh token and non-200 responses', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ error: 'invalid_grant' }, 401));
    await expect(
      refreshLinearToken({ refreshToken: '', clientId: 'client-1', clientSecret: 'secret-1', fetch: fetchImpl }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      refreshLinearToken({
        refreshToken: 'refresh-old',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        fetch: fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'invalid_grant', status: 401 });
  });
});

describe('buildLinearAppManifest', () => {
  it('builds the agent app manifest with defaults', () => {
    const manifest = buildLinearAppManifest({
      name: 'Dirgha Agent',
      redirectUris: ['http://127.0.0.1:8787/callback'],
    });
    expect(manifest).toEqual({
      name: 'Dirgha Agent',
      description: 'Dirgha Agent - Dirgha agent application for Linear.',
      developer: 'Dirgha',
      scopes: ['read', 'write', 'app:assignable', 'app:mentionable'],
      redirectUris: ['http://127.0.0.1:8787/callback'],
      actor: 'app',
      webhookEvents: ['AgentSessionEvent'],
    });
    expect('webhookUrl' in manifest).toBe(false);
  });

  it('accepts description, developer, scopes and webhook settings', () => {
    const manifest = buildLinearAppManifest({
      name: 'Dirgha Agent',
      description: 'Picks up Linear issues and comments.',
      developer: 'Dirgha AI',
      redirectUris: ['https://agents.example.test/linear/callback'],
      scopes: ['read', 'app:assignable'],
      webhookUrl: 'https://agents.example.test/linear/webhook',
      webhookEvents: ['AgentSessionEvent', 'Issue'],
    });
    expect(manifest).toMatchObject({
      name: 'Dirgha Agent',
      description: 'Picks up Linear issues and comments.',
      developer: 'Dirgha AI',
      scopes: ['read', 'app:assignable'],
      redirectUris: ['https://agents.example.test/linear/callback'],
      actor: 'app',
      webhookUrl: 'https://agents.example.test/linear/webhook',
      webhookEvents: ['AgentSessionEvent', 'Issue'],
    });
  });

  it('validates the name, redirect URIs, scopes and webhook URL', () => {
    expect(() => buildLinearAppManifest({ name: '', redirectUris: ['http://127.0.0.1/cb'] })).toThrow(
      /name/,
    );
    expect(() => buildLinearAppManifest({ name: 'Dirgha Agent', redirectUris: [] })).toThrow(
      /redirect URI/,
    );
    expect(() =>
      buildLinearAppManifest({ name: 'Dirgha Agent', redirectUris: ['not a url'] }),
    ).toThrow(/absolute URL/);
    expect(() =>
      buildLinearAppManifest({
        name: 'Dirgha Agent',
        redirectUris: ['http://127.0.0.1/cb'],
        scopes: ['nope'],
      }),
    ).toThrow(/Unknown Linear OAuth scope/);
    expect(() =>
      buildLinearAppManifest({
        name: 'Dirgha Agent',
        redirectUris: ['http://127.0.0.1/cb'],
        webhookUrl: 'ftp://example.test/hook',
      }),
    ).toThrow(/http or https/);
  });
});
