import { describe, expect, it, vi } from 'vitest';
import {
  buildLinearSignal,
  createLinearAgentClient,
  createLinearAgentWebhookHandler,
  handleAgentSessionEvent,
  signLinearWebhook,
  withLinearActivitySignal,
  type LinearAgentClient,
  type LinearAgentSessionEvent,
  type HandleAgentSessionEventDeps,
} from '../linear-agent.js';

const SECRET = 'linear-signal-test';
const NOW = 1_800_000_000_000;

function clientFixture() {
  const activities: Array<Parameters<LinearAgentClient['createActivity']>[0]> = [];
  const updates: unknown[] = [];
  const client: LinearAgentClient = {
    createActivity: vi.fn(async (input) => {
      activities.push(input);
    }),
    updateSession: vi.fn(async (input) => {
      updates.push(input);
    }),
    createSessionOnIssue: vi.fn(async () => ({ sessionId: 'new' })),
    createSessionOnComment: vi.fn(async () => ({ sessionId: 'new' })),
  };
  return { client, activities, updates };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sessionEvent(event: Partial<LinearAgentSessionEvent> = {}): LinearAgentSessionEvent {
  return {
    type: 'AgentSessionEvent',
    action: 'created',
    agentSession: { id: 'session-1', issue: { identifier: 'ENG-11' } },
    ...event,
  };
}

function stopEvent(id = 'stop-1'): Partial<LinearAgentSessionEvent> {
  return {
    action: 'prompted',
    agentActivity: { id, type: 'prompt', signal: 'stop' },
  };
}

function receiver(client: LinearAgentClient, onSession: HandleAgentSessionEventDeps['onSession']) {
  return createLinearAgentWebhookHandler({
    secret: SECRET,
    client,
    onSession,
    now: () => NOW,
  });
}

function request(handler: ReturnType<typeof receiver>, event: Partial<LinearAgentSessionEvent>) {
  const rawBody = JSON.stringify(sessionEvent({ webhookTimestamp: NOW, ...event }));
  return handler({
    headers: { 'linear-signature': signLinearWebhook(rawBody, SECRET) },
    rawBody,
  });
}

describe('Linear Agent Signals', () => {
  it('builds top-level auth/select fields with documented optional metadata', () => {
    expect(
      buildLinearSignal({
        signal: 'auth',
        url: ' https://example.com/authorize ',
        userId: 'user-1',
        providerName: 'Example',
      }),
    ).toEqual({
      signal: 'auth',
      signalMetadata: {
        url: 'https://example.com/authorize',
        userId: 'user-1',
        providerName: 'Example',
      },
    });
    expect(
      buildLinearSignal({
        signal: 'select',
        options: [' first ', { label: 'Second', value: 'second' }],
      }),
    ).toEqual({
      signal: 'select',
      signalMetadata: { options: [{ value: 'first' }, { label: 'Second', value: 'second' }] },
    });
    expect(
      withLinearActivitySignal(
        { type: 'elicitation', body: 'Authorize access?' },
        buildLinearSignal({ signal: 'auth', url: 'https://example.com' }),
      ),
    ).toEqual({
      content: { type: 'elicitation', body: 'Authorize access?' },
      signal: 'auth',
      signalMetadata: { url: 'https://example.com/' },
    });
    expect(() => buildLinearSignal({ signal: 'auth', url: 'not-a-url' })).toThrow(/Absolute URL/);
    expect(() => buildLinearSignal({ signal: 'auth', url: 'javascript:alert(1)' })).toThrow(
      /http or https/,
    );
    expect(() => buildLinearSignal({ signal: 'select', options: ['  '] })).toThrow(/non-empty/);
    expect(() => buildLinearSignal({ signal: 'select', options: [] })).toThrow(/non-empty/);
    expect(() => buildLinearSignal({ signal: 'stop' } as never)).toThrow(/incoming prompt/);
    expect(() =>
      withLinearActivitySignal(
        { type: 'response', body: '?' },
        buildLinearSignal({ signal: 'select', options: ['yes'] }),
      ),
    ).toThrow(/elicitation/);
  });

  it('serializes top-level signal metadata and preserves ordinary GraphQL input', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ data: { agentActivityCreate: { success: true } } }));
    }) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'token', fetchImpl });
    await client.createActivity({
      agentSessionId: 'session-1',
      ...withLinearActivitySignal(
        { type: 'elicitation', body: 'Authorize access?' },
        buildLinearSignal({ signal: 'auth', url: 'https://example.com/oauth' }),
      ),
    });
    expect(requests[0]).toMatchObject({
      variables: {
        input: {
          agentSessionId: 'session-1',
          content: { type: 'elicitation', body: 'Authorize access?' },
          signal: 'auth',
          signalMetadata: { url: 'https://example.com/oauth' },
        },
      },
    });
    expect(requests[0]?.variables).not.toHaveProperty('input.content.signal');
    await client.createActivity({
      agentSessionId: 'session-1',
      content: { type: 'thought', body: 'ordinary' },
    });
    expect(requests[1]?.variables).toEqual({
      input: { agentSessionId: 'session-1', content: { type: 'thought', body: 'ordinary' } },
    });
  });

  it('rejects invalid raw signal inputs before any GraphQL request', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ data: { agentActivityCreate: { success: true } } }));
    }) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: 'token', fetchImpl });
    for (const input of [
      { agentSessionId: 's', content: { type: 'elicitation' }, signal: 'select' },
      { agentSessionId: 's', content: { type: 'thought' }, signalMetadata: { options: ['one'] } },
      {
        agentSessionId: 's',
        content: { type: 'elicitation' },
        signal: 'stop',
        signalMetadata: {},
      },
      {
        agentSessionId: 's',
        content: { type: 'response', signal: 'stop', signalMetadata: {} },
      },
      {
        agentSessionId: 's',
        content: { type: 'thought' },
        signal: 'select',
        signalMetadata: { options: ['value' as unknown as { value: string }] },
      },
    ]) {
      await expect(client.createActivity(input as never)).rejects.toThrow();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('acknowledges signed prompt stop with a plain response, not an outgoing stop signal', async () => {
    const { client, activities } = clientFixture();
    const onSession = vi.fn();
    const response = request(receiver(client, onSession), stopEvent());
    expect(response.status).toBe(200);
    expect(await response.result).toMatchObject({ handled: true, stopped: true, activities: 1 });
    expect(onSession).not.toHaveBeenCalled();
    expect(activities).toEqual([
      {
        agentSessionId: 'session-1',
        content: {
          type: 'response',
          body: 'Dirgha stopped this session. Stopping autonomous work.',
        },
      },
    ]);
  });

  it('coalesces stops and replays all activity ids without blocking new work', async () => {
    const { client, activities } = clientFixture();
    const ack = deferred<void>();
    client.createActivity = vi.fn(async (input) => {
      activities.push(input);
      await ack.promise;
    });
    const onSession = vi.fn(() => ({ summary: 'Fresh prompt finished.' }));
    const handler = receiver(client, onSession);
    const first = request(handler, stopEvent('stop-1')).result!;
    const second = request(handler, stopEvent('stop-2')).result!;
    await vi.waitFor(() => expect(client.createActivity).toHaveBeenCalledTimes(1));
    ack.resolve();
    expect((await first).activities).toBe(1);
    expect((await second).activities).toBe(1);
    expect(await request(handler, stopEvent('stop-1')).result).toMatchObject({ stopped: true });
    expect(await request(handler, stopEvent('stop-2')).result).toMatchObject({ stopped: true });
    expect(onSession).not.toHaveBeenCalled();
    expect(activities).toHaveLength(1);

    // Cached replay must not leave a stopped placeholder behind for new prompts.
    expect(await request(handler, { action: 'created' }).result).toMatchObject({ handled: true });
    expect(onSession).toHaveBeenCalledOnce();
    // New work emits a thought and a response, but no extra stop acknowledgement.
    expect(activities).toHaveLength(3);
    expect(await request(handler, stopEvent('stop-2')).result).toMatchObject({ stopped: true });
    expect(activities).toHaveLength(3);
  });

  it('shares one retry between coalesced waiters on a failed acknowledgement', async () => {
    const { client, activities } = clientFixture();
    const firstAck = deferred<void>();
    let acknowledgements = 0;
    client.createActivity = vi.fn(async (input) => {
      activities.push(input);
      if (input.content.type === 'response') {
        acknowledgements += 1;
        if (acknowledgements === 1) await firstAck.promise;
      }
    });
    const onSession = vi.fn();
    const handler = receiver(client, onSession);
    const first = request(handler, stopEvent('stop-1')).result!;
    const second = request(handler, stopEvent('stop-2')).result!;
    const third = request(handler, stopEvent('stop-3')).result!;
    await vi.waitFor(() => expect(acknowledgements).toBe(1));
    firstAck.reject(new Error('Linear acknowledgement unavailable'));
    await expect(first).resolves.toMatchObject({
      handled: false,
      error: 'Linear acknowledgement unavailable',
    });
    const results = await Promise.all([second, third]);
    expect(results.every((result) => result.stopped && result.activities === 1)).toBe(true);
    expect(acknowledgements).toBe(2);
    expect(onSession).not.toHaveBeenCalled();
    for (const id of ['stop-2', 'stop-3']) {
      expect(await request(handler, stopEvent(id)).result).toMatchObject({ stopped: true });
    }
    expect(acknowledgements).toBe(2);
  });

  it('cancels active work and suppresses late normal responses and review artifacts', async () => {
    const { client, activities, updates } = clientFixture();
    const started = deferred<AbortSignal>();
    const finish = deferred<{ summary: string; prUrl: string }>();
    const handler = receiver(client, (context) => {
      started.resolve(context.signal!);
      return finish.promise;
    });
    const working = request(handler, {}).result!;
    const signal = await started.promise;
    await request(handler, stopEvent()).result;
    expect(signal.aborted).toBe(true);
    finish.resolve({ summary: 'late', prUrl: 'https://github.com/acme/repo/pull/1' });
    expect(await working).toMatchObject({ stopped: true, externalUrls: [] });
    expect(updates).toHaveLength(0);
    expect(activities).toHaveLength(2);
    expect(activities.every((activity) => activity.signal === undefined)).toBe(true);
    expect(activities.some(({ content }) => content.body === 'late')).toBe(false);
  });

  it('orders an already-started error before the stop acknowledgement', async () => {
    const { client, activities } = clientFixture();
    const finalResponse = deferred<void>();
    client.createActivity = vi.fn(async (input) => {
      activities.push(input);
      if (input.content.type === 'thought') return;
      await finalResponse.promise;
    });
    const handler = receiver(client, async () => {
      throw new Error('task failure');
    });
    const working = request(handler, {}).result!;
    // The error activity starts first; while it is pending a stop cancels the task.
    await vi.waitFor(() => expect(client.createActivity).toHaveBeenCalledTimes(2));
    const stopping = request(handler, stopEvent()).result!;
    expect(client.createActivity).toHaveBeenCalledTimes(2);
    // The queue preserves causal write order: release the earlier error so the
    // already-linked acknowledgement can run instead of waiting on its predecessor.
    finalResponse.resolve();
    expect(await stopping).toMatchObject({ stopped: true });
    expect(await working).toMatchObject({ stopped: true });
    expect(activities.map(({ content }) => content.type)).toEqual(['thought', 'error', 'response']);
  });

  it('retains shared stop state and abort signals across overlapping prompts', async () => {
    const { client, activities } = clientFixture();
    const first = deferred<void>();
    const second = deferred<void>();
    const signals: AbortSignal[] = [];
    const handler = receiver(client, (context) => {
      signals.push(context.signal!);
      return context.prompt === 'first'
        ? first.promise.then(() => ({ summary: 'first response' }))
        : second.promise.then(() => ({ summary: 'late response' }));
    });
    const working = request(handler, {
      action: 'prompted',
      agentActivity: { body: 'first' },
    }).result!;
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const overlapping = request(handler, {
      action: 'prompted',
      agentActivity: { body: 'second' },
    }).result!;
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    first.resolve();
    expect(await working).not.toHaveProperty('stopped');
    await request(handler, stopEvent()).result;
    expect(signals[1]?.aborted).toBe(true);
    second.resolve();
    expect(await overlapping).toMatchObject({ stopped: true });
    expect(activities.some(({ content }) => content.body === 'late response')).toBe(false);
  });

  it('suppresses aborted task errors and exposes their diagnostic in the session result', async () => {
    const { client, activities } = clientFixture();
    const started = deferred<void>();
    const handler = receiver(client, (context) => {
      started.resolve();
      return new Promise<never>((_resolve, reject) => {
        context.signal!.addEventListener('abort', () => reject(new Error('shell killed')), {
          once: true,
        });
      });
    });
    const working = request(handler, {}).result!;
    await started.promise;
    await request(handler, stopEvent()).result;
    expect(await working).toMatchObject({ stopped: true, error: 'shell killed' });
    expect(activities.some(({ content }) => content.type === 'error')).toBe(false);
  });

  it('retries a failed stop acknowledgement with a different activity id while work settles', async () => {
    const { client } = clientFixture();
    const started = deferred<void>();
    const finish = deferred<{ summary: string }>();
    let stops = 0;
    client.createActivity = vi.fn(async (input) => {
      if (input.content.type !== 'thought' && ++stops === 1) throw new Error('offline');
    });
    const handler = receiver(client, () => {
      started.resolve();
      return finish.promise;
    });
    const working = request(handler, {}).result!;
    await started.promise;
    await expect(request(handler, stopEvent()).result).resolves.toMatchObject({
      handled: false,
      error: 'offline',
    });
    const retry = request(handler, stopEvent('stop-2')).result!;
    await vi.waitFor(() => expect(stops).toBe(2));
    await expect(retry).resolves.toMatchObject({
      stopped: true,
    });
    finish.resolve({ summary: 'late' });
    expect(await working).toMatchObject({ stopped: true });
    expect(stops).toBe(2);
  });

  it('retains stop state and coalesced IDs while a retry acknowledgement is pending', async () => {
    const { client, activities } = clientFixture();
    const started = deferred<void>();
    const finish = deferred<{ summary: string }>();
    const retryAcknowledgement = deferred<void>();
    let attempts = 0;
    client.createActivity = vi.fn(async (input) => {
      activities.push(input);
      if (input.content.body === 'Dirgha stopped this session. Stopping autonomous work.') {
        if (++attempts === 1) throw new Error('offline');
        await retryAcknowledgement.promise;
      }
    });
    const onSession = vi.fn(() => {
      started.resolve();
      return finish.promise;
    });
    const handler = receiver(client, onSession);
    const working = request(handler, {}).result!;
    await started.promise;
    await expect(request(handler, stopEvent()).result).resolves.toMatchObject({
      handled: false,
      error: 'offline',
    });
    const retry = request(handler, stopEvent('stop-2')).result!;
    await vi.waitFor(() => expect(attempts).toBe(2));
    const coalesced = request(handler, stopEvent('stop-3')).result!;
    let settled = false;
    void coalesced.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(onSession).toHaveBeenCalledOnce();
    expect(attempts).toBe(2);
    retryAcknowledgement.resolve();
    expect(await retry).toMatchObject({ stopped: true });
    expect(await coalesced).toMatchObject({ stopped: true });
    finish.resolve({ summary: 'late' });
    expect(await working).toMatchObject({ stopped: true });
    expect(await request(handler, stopEvent('stop-3')).result).toMatchObject({ stopped: true });
    expect(attempts).toBe(2);
  });

  it('releases failed stop state once there is no running work', async () => {
    const { client } = clientFixture();
    client.createActivity = vi.fn().mockRejectedValueOnce(new Error('offline'));
    const handler = receiver(client, () => ({ summary: 'fresh session' }));
    await expect(request(handler, stopEvent()).result).resolves.toMatchObject({
      handled: false,
      error: 'offline',
    });
    await expect(request(handler, {}).result!).resolves.toMatchObject({
      handled: true,
      activities: 2,
    });
  });

  it('rejects unsigned injected stop signals', async () => {
    const { client } = clientFixture();
    const handler = receiver(client, vi.fn());
    const rawBody = JSON.stringify(sessionEvent({ webhookTimestamp: NOW, ...stopEvent() }));
    const response = handler({
      headers: { 'linear-signature': '0'.repeat(64) },
      rawBody,
    });
    expect(response.status).toBe(401);
    expect(response.result).toBeUndefined();
    expect(client.createActivity).not.toHaveBeenCalled();
  });

  it('isolates sessions that receive a stop with no running task', async () => {
    const { client, activities } = clientFixture();
    const deps = { client, onSession: vi.fn(async () => ({ summary: 'done' })) };
    await handleAgentSessionEvent(sessionEvent({ agentSession: { id: 'different' } }), deps);
    await handleAgentSessionEvent(sessionEvent(stopEvent()), deps);
    expect(deps.onSession).toHaveBeenCalledTimes(1);
    expect(activities).toHaveLength(3);
    expect(activities[2]?.signal).toBeUndefined();
    expect(activities[2]?.content.type).toBe('response');
  });
});
