import { describe, expect, it, vi } from 'vitest';
import {
  LINEAR_APP_MANIFEST_SCHEMA_URL,
  LINEAR_AUTHORIZE_ENDPOINT,
  LINEAR_OAUTH_DEFAULT_SCOPES,
  LINEAR_TOKEN_ENDPOINT,
  LinearOAuthError,
  buildLinearAppManifest,
  buildLinearAppManifestUrl,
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
    expect(() => buildLinearAuthorizeUrl({ ...base, scopes: ['read', 'admin'] })).toThrow(
      /admin scope cannot be requested with actor=app/,
    );
    expect(() =>
      buildLinearAuthorizeUrl({ ...base, scopes: ['read', 'app:mentionable'], actor: 'user' }),
    ).toThrow(/App-only scopes cannot be requested with actor=user/);
  });
});

describe('normalizeLinearOAuthScopes', () => {
  it('defaults to the agent scopes and validates entries', () => {
    expect(normalizeLinearOAuthScopes()).toEqual([...LINEAR_OAUTH_DEFAULT_SCOPES]);
    expect(normalizeLinearOAuthScopes([' read ', 'write'])).toEqual(['read', 'write']);
    expect(normalizeLinearOAuthScopes(['read', 'timeSchedule:write'])).toEqual(['read', 'timeSchedule:write']);
    expect(normalizeLinearOAuthScopes(['customer:read', 'initiative:write', 'customView:read'])).toEqual([
      'customer:read',
      'initiative:write',
      'customView:read',
    ]);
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

  it('redacts echoed credentials from OAuth error responses', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        { error: 'invalid_grant', error_description: 'Reject secret-1 and code-1' },
        400,
      ),
    );
    const error = await exchangeLinearCode({
      code: 'code-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:8787/callback',
      fetch: fetchImpl,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LinearOAuthError);
    expect((error as Error).message).toContain('Reject <redacted> and <redacted>');
    expect((error as Error).message).not.toContain('secret-1');
    expect((error as Error).message).not.toContain('code-1');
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

  it('normalizes response body read failures', async () => {
    const unreadable = {
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('stream reset');
      },
    } as Response;
    const fetchImpl = vi.fn(async () => unreadable) as unknown as typeof fetch;
    await expect(
      exchangeLinearCode({
        code: 'code-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        redirectUri: 'http://127.0.0.1:8787/callback',
        fetch: fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'network_error', status: 200 });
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

  it('redacts raw and form-encoded credentials from failed exchanges', async () => {
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      throw new Error(`request body was ${String(init?.body)}`);
    }) as unknown as typeof fetch;
    const code = 'c o/d+e&=';
    const clientSecret = 's e/c+r&=';
    for (const error of [
      await exchangeLinearCode({
        code, clientId: 'client-1', clientSecret, redirectUri: 'http://127.0.0.1:8787/callback', fetch: fetchImpl,
      }).catch((reason) => reason as Error),
      await refreshLinearToken({
        refreshToken: code, clientId: 'client-1', clientSecret, fetch: fetchImpl,
      }).catch((reason) => reason as Error),
    ]) {
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('<redacted>');
      for (const credential of [code, clientSecret]) {
        expect(error.message).not.toContain(credential);
        expect(error.message).not.toContain(encodeURIComponent(credential));
        expect(error.message).not.toContain(new URLSearchParams({ credential }).toString().slice('credential='.length));
      }
    }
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
  it('builds the official v1 manifest and a pre-filled creation URL', () => {
    const manifest = buildLinearAppManifest({
      name: 'Dirgha Agent',
      redirectUris: ['http://127.0.0.1:8787/callback'],
    });
    expect(manifest).toEqual({
      $schema: LINEAR_APP_MANIFEST_SCHEMA_URL,
      schemaVersion: '1.0.0',
      distribution: 'private',
      display: { description: 'Dirgha Agent - Dirgha agent application for Linear.' },
      developer: { name: 'Dirgha' },
      oauth: {
        client_name: 'Dirgha Agent',
        client_uri: 'https://github.com/Dirgha-AI/dirgha',
        redirect_uris: ['http://127.0.0.1:8787/callback'],
        grant_types: ['authorization_code'],
      },
    });
    expect(manifest).not.toHaveProperty('actor');
    expect(manifest).not.toHaveProperty('scopes');

    const createUrl = new URL(buildLinearAppManifestUrl(manifest));
    expect(`${createUrl.origin}${createUrl.pathname}`).toBe(
      'https://linear.app/settings/api/applications/private/new',
    );
    expect(JSON.parse(createUrl.searchParams.get('manifest') ?? '')).toEqual(manifest);
  });

  it('accepts display, developer, distribution and HTTPS webhook settings', () => {
    const manifest = buildLinearAppManifest({
      name: 'Dirgha Agent',
      description: 'Picks up Linear issues and comments.',
      developer: 'Dirgha AI',
      clientUri: 'https://agents.example.test/docs',
      distribution: 'public',
      iconUrl: 'https://agents.example.test/icon.png',
      redirectUris: ['https://agents.example.test/linear/callback'],
      webhookUrl: 'https://agents.example.test/linear/webhook',
      webhookEnabled: false,
      webhookEvents: ['AgentSessionEvent', 'Issue'],
    });
    expect(manifest).toEqual({
      $schema: LINEAR_APP_MANIFEST_SCHEMA_URL,
      schemaVersion: '1.0.0',
      distribution: 'public',
      display: {
        description: 'Picks up Linear issues and comments.',
        iconUrl: 'https://agents.example.test/icon.png',
      },
      developer: { name: 'Dirgha AI' },
      oauth: {
        client_name: 'Dirgha Agent',
        client_uri: 'https://agents.example.test/docs',
        redirect_uris: ['https://agents.example.test/linear/callback'],
        grant_types: ['authorization_code'],
      },
      webhook: {
        enabled: false,
        url: 'https://agents.example.test/linear/webhook',
        resourceTypes: ['AgentSessionEvent', 'Issue'],
      },
    });
    const createUrl = new URL(buildLinearAppManifestUrl(manifest));
    expect(createUrl.pathname).toBe('/settings/api/applications/public/new');
    expect(JSON.parse(createUrl.searchParams.get('manifest') ?? '')).toEqual(manifest);
  });

  it('defaults webhook subscriptions to AgentSessionEvent when a URL is supplied', () => {
    const manifest = buildLinearAppManifest({
      name: 'Dirgha Agent',
      redirectUris: ['https://agents.example.test/callback'],
      webhookUrl: 'https://agents.example.test/webhook',
    });
    expect(manifest.webhook).toEqual({
      enabled: true,
      url: 'https://agents.example.test/webhook',
      resourceTypes: ['AgentSessionEvent'],
    });
  });

  it('rejects names and metadata forbidden by the official schema', () => {
    const base = { name: 'Dirgha Agent', redirectUris: ['http://127.0.0.1/cb'] };
    expect(() => buildLinearAppManifest({ ...base, name: '' })).toThrow(/name/);
    expect(() => buildLinearAppManifest({ ...base, name: 'Dirgha Linear' })).toThrow(
      /must not contain/,
    );
    expect(() => buildLinearAppManifest({ ...base, name: 'x'.repeat(81) })).toThrow(
      /between 2 and 80/,
    );
    expect(() => buildLinearAppManifest({ ...base, developer: 'D' })).toThrow(/developer/);
    expect(() => buildLinearAppManifest({ ...base, description: 'x'.repeat(1001) })).toThrow(
      /1000 characters/,
    );
    expect(() => buildLinearAppManifest({ ...base, distribution: 'global' as never })).toThrow(
      /distribution/,
    );
    expect(() => buildLinearAppManifest({ ...base, clientUri: '/relative' })).toThrow(/absolute URL/);
    expect(() => buildLinearAppManifest({ ...base, iconUrl: 'ftp://example.test/icon' })).toThrow(
      /http or https/,
    );
  });

  it('validates redirect URIs, HTTPS webhooks and resource subscriptions', () => {
    const base = { name: 'Dirgha Agent', redirectUris: ['http://127.0.0.1/cb'] };
    expect(() => buildLinearAppManifest({ name: 'Dirgha Agent', redirectUris: [] })).toThrow(
      /redirect URI/,
    );
    expect(() =>
      buildLinearAppManifest({ name: 'Dirgha Agent', redirectUris: ['not a url'] }),
    ).toThrow(/absolute URL/);
    expect(() =>
      buildLinearAppManifest({
        ...base,
        redirectUris: [...base.redirectUris, ...base.redirectUris],
      }),
    ).toThrow(/unique values/);
    expect(() =>
      buildLinearAppManifest({
        ...base,
        redirectUris: Array.from({ length: 33 }, (_, index) => `https://example.test/cb/${index}`),
      }),
    ).toThrow(/at most 32/);
    expect(() =>
      buildLinearAppManifest({ ...base, webhookUrl: 'http://example.test/hook' }),
    ).toThrow(/must use https/);
    expect(() => buildLinearAppManifest({ ...base, webhookEvents: ['Issue'] })).toThrow(
      /require webhookUrl/,
    );
    expect(() =>
      buildLinearAppManifest({
        ...base,
        webhookUrl: 'https://example.test/hook',
        webhookEvents: ['Issue', 'Issue'],
      }),
    ).toThrow(/unique values/);
    expect(() =>
      buildLinearAppManifest({
        ...base,
        webhookUrl: 'https://example.test/hook',
        webhookEvents: ['NotAResource'],
      }),
    ).toThrow(/Unknown Linear webhook resource type/);
  });
});
