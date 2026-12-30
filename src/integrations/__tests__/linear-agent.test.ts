import { describe, expect, it, vi } from 'vitest';
import {
  createLinearAgentClient,
  createLinearAgentServer,
  createLinearAgentWebhookHandler,
  handleAgentSessionEvent,
  signLinearWebhook,
  verifyLinearSignature,
  verifyLinearTimestamp,
  type LinearActivityContent,
  type LinearAgentActivityClient,
  type LinearAgentSessionEvent,
  type LinearAgentSessionOutcome,
} from '../linear-agent.js';

const SECRET = 'linear-webhook-secret';
const NOW = 1_800_000_000_000;

function sessionEvent(overrides: Partial<LinearAgentSessionEvent> = {}): LinearAgentSessionEvent {
  return {
    type: 'AgentSessionEvent',
    action: 'created',
    webhookTimestamp: NOW,
    agentSession: {
      id: 'session-1',
      issue: {
        id: 'issue-1',
        identifier: 'ENG-123',
        title: 'Fix accessibility on checkout page',
        description: 'Make it screen-reader friendly',
        url: 'https://linear.app/acme/issue/ENG-123',
      },
      promptContext: '<issue identifier="ENG-123">Fix accessibility</issue>',
      guidance: 'Prefer the checkout repository.',
    },
    ...overrides,
  };
}

function recordingClient(): LinearAgentActivityClient & {
  activities: Array<{ agentSessionId: string; content: LinearActivityContent }>;
  sessions: Array<{ agentSessionId: string; externalUrls: Array<{ label: string; url: string }> }>;
} {
  const activities: Array<{ agentSessionId: string; content: LinearActivityContent }> = [];
  const sessions: Array<{ agentSessionId: string; externalUrls: Array<{ label: string; url: string }> }> = [];
  return {
    activities,
    sessions,
    async createActivity(input) {
      activities.push(input);
    },
    async updateSession(input) {
      sessions.push(input);
    },
  };
}

describe('Linear webhook signatures', () => {
  it('signs and verifies the raw body with HMAC-SHA256 hex', () => {
    const body = JSON.stringify(sessionEvent());
    const signature = signLinearWebhook(body, SECRET);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyLinearSignature(body, signature, SECRET)).toBe(true);
    expect(verifyLinearSignature(body, signature.toUpperCase(), SECRET)).toBe(true);
    expect(verifyLinearSignature(Buffer.from(body), signature, SECRET)).toBe(true);
  });

  it('rejects tampered bodies, wrong secrets and missing signatures', () => {
    const body = JSON.stringify(sessionEvent());
    const signature = signLinearWebhook(body, SECRET);
    expect(verifyLinearSignature(`${body} `, signature, SECRET)).toBe(false);
    expect(verifyLinearSignature(body, signature, 'other-secret')).toBe(false);
    expect(verifyLinearSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyLinearSignature(body, '', SECRET)).toBe(false);
    expect(verifyLinearSignature(body, 'deadbeef', SECRET)).toBe(false);
    expect(verifyLinearSignature(body, signature, '')).toBe(false);
  });

  it('enforces the 60-second timestamp window', () => {
    expect(verifyLinearTimestamp(NOW, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW - 59_000, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW + 59_000, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW - 61_000, NOW)).toBe(false);
    expect(verifyLinearTimestamp(NOW + 61_000, NOW)).toBe(false);
    expect(verifyLinearTimestamp(undefined, NOW)).toBe(false);
    expect(verifyLinearTimestamp(Number.NaN, NOW)).toBe(false);
    expect(verifyLinearTimestamp(String(NOW) as unknown as number, NOW)).toBe(false);
  });
});

describe('createLinearAgentClient', () => {
  it('sends agentActivityCreate with the session id and content', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ data: { agentActivityCreate: { success: true, agentActivity: { id: 'a1' } } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'tok-1', fetchImpl });
    await client.createActivity({
      agentSessionId: 'session-1',
      content: { type: 'thought', body: 'Dirgha picked up ENG-123.' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.linear.app/graphql');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok-1');
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: { agentSessionId: string; content: LinearActivityContent } };
    };
    expect(payload.query).toContain('agentActivityCreate');
    expect(payload.variables.input).toEqual({
      agentSessionId: 'session-1',
      content: { type: 'thought', body: 'Dirgha picked up ENG-123.' },
    });
  });

  it('sends agentSessionUpdate with externalUrls', async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      return new Response(JSON.stringify({ data: { agentSessionUpdate: { success: true } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createLinearAgentClient({ apiKey: 'key-1', endpoint: 'https://example.test/graphql', fetchImpl });
    await client.updateSession({
      agentSessionId: 'session-1',
      externalUrls: [{ label: 'Pull request', url: 'https://github.com/acme/repo/pull/7' }],
    });
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { id: string; input: { externalUrls: Array<{ label: string; url: string }> } };
    };
    expect(payload.query).toContain('agentSessionUpdate');
    expect(payload.variables).toEqual({
      id: 'session-1',
      input: { externalUrls: [{ label: 'Pull request', url: 'https://github.com/acme/repo/pull/7' }] },
    });
  });

  it('adds Bearer for raw OAuth tokens without changing a prepared header or API key', async () => {
    const calls: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(
        JSON.stringify({
          data: { agentSessionCreateOnIssue: { success: true, agentSession: { id: 'session-new' } } },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    for (const [options, expected] of [
      [{ accessToken: 'oauth-token' }, 'Bearer oauth-token'],
      [{ accessToken: 'Bearer existing-token' }, 'Bearer existing-token'],
      [{ apiKey: 'lin_api_key' }, 'lin_api_key'],
    ] as const) {
      const client = createLinearAgentClient({ ...options, fetchImpl });
      await client.createSessionOnIssue({ issueId: 'ENG-12' });
      expect((calls.at(-1)?.headers as Record<string, string> | undefined)?.authorization).toBe(expected);
    }
  });

  it('creates sessions on issues and root comments with the returned session id', async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      const request = JSON.parse(String(init?.body)) as { query: string };
      const field = request.query.includes('agentSessionCreateOnIssue')
        ? 'agentSessionCreateOnIssue'
        : 'agentSessionCreateOnComment';
      const id = field === 'agentSessionCreateOnIssue' ? 'session-issue' : 'session-comment';
      return new Response(JSON.stringify({ data: { [field]: { success: true, agentSession: { id } } } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'tok-1', fetchImpl });

    await expect(
      client.createSessionOnIssue({
        issueId: 'ENG-123',
        externalUrls: [{ label: 'Dirgha', url: 'https://dirgha.example/sessions/current' }],
      }),
    ).resolves.toEqual({ sessionId: 'session-issue' });
    await expect(client.createSessionOnComment({ commentId: 'comment-uuid' })).resolves.toEqual({
      sessionId: 'session-comment',
    });

    expect(calls).toHaveLength(2);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok-1');
    const issue = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(issue.query).toContain('agentSessionCreateOnIssue(input: $input)');
    expect(issue.query).toContain('AgentSessionCreateOnIssue!');
    expect(issue.query).toContain('agentSession { id }');
    expect(issue.variables).toEqual({
      input: {
        issueId: 'ENG-123',
        externalUrls: [{ label: 'Dirgha', url: 'https://dirgha.example/sessions/current' }],
      },
    });
    const comment = JSON.parse(String(calls[1].init.body)) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(comment.query).toContain('agentSessionCreateOnComment(input: $input)');
    expect(comment.query).toContain('AgentSessionCreateOnComment!');
    expect(comment.variables).toEqual({ input: { commentId: 'comment-uuid' } });
  });

  it('rejects a successful creation payload without a session id', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: { agentSessionCreateOnIssue: { success: true } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'tok', fetchImpl });
    await expect(client.createSessionOnIssue({ issueId: 'ENG-123' })).rejects.toThrow(/no agentSession\.id/);
  });

  it('fails on GraphQL errors, unsuccessful mutations and HTTP errors', async () => {
    const graphqlError = vi.fn(async () =>
      new Response(JSON.stringify({ errors: [{ message: 'Invalid activity content' }] }), { status: 200 }),
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'tok', fetchImpl: graphqlError });
    await expect(
      client.createActivity({ agentSessionId: 's', content: { type: 'thought', body: 'x' } }),
    ).rejects.toThrow(/Invalid activity content/);

    const unsuccessful = vi.fn(async () =>
      new Response(JSON.stringify({ data: { agentActivityCreate: { success: false } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    const client2 = createLinearAgentClient({ accessToken: 'tok', fetchImpl: unsuccessful });
    await expect(
      client2.createActivity({ agentSessionId: 's', content: { type: 'thought', body: 'x' } }),
    ).rejects.toThrow(/did not succeed/);

    const httpError = vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch;
    const client3 = createLinearAgentClient({ accessToken: 'tok', fetchImpl: httpError });
    await expect(
      client3.updateSession({ agentSessionId: 's', externalUrls: [] }),
    ).rejects.toThrow(/HTTP 503/);

    expect(() => createLinearAgentClient({})).toThrow(/requires an API key/);
  });
});

describe('handleAgentSessionEvent', () => {
  it('emits thought then response and attaches the pull request URL on created', async () => {
    const client = recordingClient();
    const seen: Array<{ action: string; prompt: string; guidance?: string }> = [];
    const result = await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: (context) => {
        seen.push({ action: context.action, prompt: context.prompt, guidance: context.guidance });
        return {
          summary: 'Opened a pull request for ENG-123.',
          prUrl: 'https://github.com/acme/repo/pull/7',
          externalUrls: [{ label: 'Dashboard', url: 'https://dirgha.example/sessions/session-1' }],
        };
      },
    });
    expect(seen).toEqual([
      {
        action: 'created',
        prompt: '<issue identifier="ENG-123">Fix accessibility</issue>',
        guidance: 'Prefer the checkout repository.',
      },
    ]);
    expect(client.activities.map((entry) => entry.content.type)).toEqual(['thought', 'response']);
    expect(client.activities[0].content.body).toContain('ENG-123');
    expect(client.activities[1].content.body).toBe('Opened a pull request for ENG-123.');
    expect(client.sessions).toHaveLength(1);
    expect(client.sessions[0].externalUrls).toEqual([
      { label: 'Dashboard', url: 'https://dirgha.example/sessions/session-1' },
      { label: 'Pull request', url: 'https://github.com/acme/repo/pull/7' },
    ]);
    expect(result).toMatchObject({
      sessionId: 'session-1',
      action: 'created',
      handled: true,
      activities: 2,
    });
  });

  it('deduplicates external URLs and skips the session update when there are none', async () => {
    const client = recordingClient();
    await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: () => ({
        summary: 'Done.',
        prUrl: 'https://github.com/acme/repo/pull/7',
        externalUrls: [{ label: 'PR', url: 'https://github.com/acme/repo/pull/7' }],
      }),
    });
    expect(client.sessions[0].externalUrls).toEqual([
      { label: 'PR', url: 'https://github.com/acme/repo/pull/7' },
    ]);

    const client2 = recordingClient();
    await handleAgentSessionEvent(sessionEvent(), {
      client: client2,
      onSession: () => ({ summary: 'No PR needed.' }),
    });
    expect(client2.sessions).toHaveLength(0);
  });

  it('uses the follow-up message as the prompt on prompted events', async () => {
    const client = recordingClient();
    let prompt = '';
    const result = await handleAgentSessionEvent(
      sessionEvent({
        action: 'prompted',
        agentActivity: { id: 'act-1', type: 'prompt', body: 'Please add a regression test.' },
      }),
      {
        client,
        onSession: (context) => {
          prompt = context.prompt;
          return { summary: 'Added the regression test.' };
        },
      },
    );
    expect(prompt).toBe('Please add a regression test.');
    expect(client.activities[0].content.body).toContain('follow-up');
    expect(result.action).toBe('prompted');
    expect(result.activities).toBe(2);
  });

  it('emits an error activity and returns the failure when the handler throws', async () => {
    const client = recordingClient();
    const result = await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: () => {
        throw new Error('repository not configured');
      },
    });
    expect(client.activities.map((entry) => entry.content.type)).toEqual(['thought', 'error']);
    expect(client.activities[1].content.body).toContain('repository not configured');
    expect(result).toMatchObject({ handled: true, activities: 2, error: 'repository not configured' });
    expect(client.sessions).toHaveLength(0);
  });

  it('ignores unknown actions and rejects payloads without a session id', async () => {
    const client = recordingClient();
    const ignored = await handleAgentSessionEvent(sessionEvent({ action: 'removed' }), {
      client,
      onSession: () => ({ summary: 'unused' }),
    });
    expect(ignored).toMatchObject({ handled: false, activities: 0 });
    expect(client.activities).toHaveLength(0);

    await expect(
      handleAgentSessionEvent({ type: 'AgentSessionEvent', action: 'created' }, { client, onSession: () => ({ summary: 'x' }) }),
    ).rejects.toThrow(/agentSession\.id/);
  });
});

describe('createLinearAgentWebhookHandler', () => {
  function signedRequest(event: unknown, options: { secret?: string; timestamp?: number } = {}) {
    const rawBody = JSON.stringify(event);
    const signature = signLinearWebhook(rawBody, options.secret ?? SECRET);
    return {
      headers: {
        'linear-signature': signature,
        ...(options.timestamp !== undefined ? { 'linear-timestamp': String(options.timestamp) } : {}),
      },
      rawBody,
    };
  }

  it('rejects invalid signatures without touching the client', () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: 'x' }),
      now: () => NOW,
    });
    const request = signedRequest(sessionEvent());
    request.headers['linear-signature'] = '0'.repeat(64);
    const response = handler(request);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ ok: false, error: 'invalid_signature' });
    expect(response.result).toBeUndefined();
    expect(client.activities).toHaveLength(0);
  });

  it('rejects invalid JSON and stale timestamps', () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: 'x' }),
      now: () => NOW,
    });
    const rawBody = '{not json';
    const badJson = handler({
      headers: { 'linear-signature': signLinearWebhook(rawBody, SECRET) },
      rawBody,
    });
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe('invalid_json');

    const stale = handler(signedRequest(sessionEvent({ webhookTimestamp: NOW - 120_000 })));
    expect(stale.status).toBe(401);
    expect(stale.body.error).toBe('stale_timestamp');

    const missingBodyTimestamp = handler(
      signedRequest(sessionEvent({ webhookTimestamp: undefined }), { timestamp: NOW }),
    );
    expect(missingBodyTimestamp.status).toBe(401);
    expect(missingBodyTimestamp.body.error).toBe('stale_timestamp');

    const stringTimestamp = handler(
      signedRequest({ ...sessionEvent(), webhookTimestamp: String(NOW) }),
    );
    expect(stringTimestamp.status).toBe(401);
    expect(stringTimestamp.body.error).toBe('stale_timestamp');
  });

  it('accepts a signed AgentSessionEvent and returns the processing promise', async () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: (context): LinearAgentSessionOutcome => ({
        summary: `Handled ${context.issue?.identifier}`,
        prUrl: 'https://github.com/acme/repo/pull/9',
      }),
      now: () => NOW,
    });
    const response = handler(signedRequest(sessionEvent()));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, accepted: true });
    const result = await response.result;
    expect(result).toMatchObject({ sessionId: 'session-1', action: 'created', handled: true, activities: 2 });
    expect(client.activities).toHaveLength(2);
    expect(client.sessions[0].externalUrls).toEqual([
      { label: 'Pull request', url: 'https://github.com/acme/repo/pull/9' },
    ]);
  });

  it('acknowledges non-AgentSessionEvent webhooks without processing', () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: 'x' }),
      now: () => NOW,
    });
    const response = handler(signedRequest({ type: 'Issue', action: 'create', webhookTimestamp: NOW }));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, ignored: true, type: 'Issue' });
    expect(response.result).toBeUndefined();
  });
});

describe('createLinearAgentServer', () => {
  it('serves signed webhooks over HTTP and records activities', async () => {
    const client = recordingClient();
    const results: Array<{ sessionId: string; handled: boolean }> = [];
    const server = createLinearAgentServer({
      secret: SECRET,
      client,
      onSession: () => ({ summary: 'Done over HTTP.' }),
      host: '127.0.0.1',
      port: 0,
      onResult: (result) => results.push({ sessionId: result.sessionId, handled: result.handled }),
    });
    const address = await server.listen();
    try {
      const body = JSON.stringify(sessionEvent({ webhookTimestamp: Date.now() }));
      const signature = signLinearWebhook(body, SECRET);
      const ok = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'linear-signature': signature },
        body,
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, accepted: true });
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0]).toEqual({ sessionId: 'session-1', handled: true });
      expect(client.activities.map((entry) => entry.content.type)).toEqual(['thought', 'response']);

      const bad = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'linear-signature': '0'.repeat(64) },
        body,
      });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toEqual({ ok: false, error: 'invalid_signature' });
    } finally {
      await server.close();
    }
  });
});
