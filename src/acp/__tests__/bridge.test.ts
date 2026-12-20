import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { AcpBridge, AcpError, type AcpBridgeOptions, type AcpPromptRequest } from '../bridge.js';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/**
 * Fake IDE client: writes JSON-RPC lines into the bridge's input and reads
 * the bridge's output line by line with a bounded wait.
 */
class FakeIdeClient {
  private readonly input: PassThrough;
  private readonly output: PassThrough;
  private readonly queue: JsonRpcMessage[] = [];
  private readonly waiters: Array<(message: JsonRpcMessage) => void> = [];
  private buffer = '';
  private nextId = 1;

  constructor(
    private readonly bridge: AcpBridge,
    transport: { input: PassThrough; output: PassThrough },
  ) {
    this.input = transport.input;
    this.output = transport.output;
    this.output.setEncoding('utf8');
    this.output.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as JsonRpcMessage;
        const waiter = this.waiters.shift();
        if (waiter) waiter(message);
        else this.queue.push(message);
      }
    });
  }

  send(message: JsonRpcMessage): void {
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  request(method: string, params?: Record<string, unknown>): number {
    const id = this.nextId++;
    this.send({ id, method, params });
    return id;
  }

  async next(timeoutMs = 2_000): Promise<JsonRpcMessage> {
    const queued = this.queue.shift();
    if (queued) return queued;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('FakeIdeClient: timed out waiting for a bridge message'));
      }, timeoutMs);
      const waiter = (message: JsonRpcMessage): void => {
        clearTimeout(timer);
        resolve(message);
      };
      this.waiters.push(waiter);
    });
  }

  async responseFor(id: number, timeoutMs = 2_000): Promise<JsonRpcMessage> {
    const notifications: JsonRpcMessage[] = [];
    for (;;) {
      const message = await this.next(timeoutMs);
      if (message.id === id && !message.method) return { ...message, notifications };
      notifications.push(message);
    }
  }

  async call(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage & { notifications: JsonRpcMessage[] }> {
    const id = this.request(method, params);
    return (await this.responseFor(id)) as JsonRpcMessage & { notifications: JsonRpcMessage[] };
  }

  async close(): Promise<void> {
    this.input.end();
    await this.bridge.closed;
  }
}

function createHarness(options: Partial<AcpBridgeOptions> = {}): {
  bridge: AcpBridge;
  ide: FakeIdeClient;
  input: PassThrough;
  output: PassThrough;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  const bridge = new AcpBridge({
    transport: { input, output },
    agentInfo: { name: 'dirgha', version: '2.2.3' },
    requestTimeoutMs: 1_000,
    ...options,
  });
  const ide = new FakeIdeClient(bridge, { input, output });
  bridge.start();
  return { bridge, ide, input, output };
}

const harnesses: Array<{ bridge: AcpBridge }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.bridge.close();
  }
});

describe('ACP bridge handshake', () => {
  it('answers initialize with version, agent info and capabilities', async () => {
    const { bridge, ide } = createHarness();
    harnesses.push({ bridge });

    const response = await ide.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'fake-ide', version: '1.0.0' },
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: 'dirgha', version: '2.2.3' },
      agentCapabilities: { streaming: true, tools: true },
      authMethods: [],
    });
  });

  it('allocates sessions through the injected factory and hook', async () => {
    const onSessionNew = vi.fn();
    const { bridge, ide } = createHarness({ onSessionNew, newSessionId: () => 'session-1' });
    harnesses.push({ bridge });

    const response = await ide.call('session/new', { cwd: '/tmp/project', mcpServers: [] });
    expect(response.result).toEqual({ sessionId: 'session-1' });
    expect(onSessionNew).toHaveBeenCalledWith('session-1');
  });

  it('streams prompt updates before the turn result', async () => {
    const { bridge, ide } = createHarness({
      promptHandler: async ({ sendUpdate }: AcpPromptRequest) => {
        sendUpdate({ kind: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } });
        sendUpdate({ kind: 'agent_message_chunk', content: { type: 'text', text: 'lo' } });
        return { stopReason: 'end_turn', lastMessage: 'Hello' };
      },
    });
    harnesses.push({ bridge });

    const response = await ide.call('session/prompt', {
      sessionId: 'session-1',
      prompt: [
        { type: 'text', text: 'Say ' },
        { type: 'text', text: 'hello' },
      ],
    });

    expect(response.result).toEqual({ stopReason: 'end_turn', lastMessage: 'Hello' });
    expect(response.notifications).toHaveLength(2);
    expect(response.notifications.map((message) => message.params)).toEqual([
      {
        sessionId: 'session-1',
        update: { kind: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } },
      },
      {
        sessionId: 'session-1',
        update: { kind: 'agent_message_chunk', content: { type: 'text', text: 'lo' } },
      },
    ]);
  });

  it('passes the concatenated prompt text to the handler', async () => {
    let seen = '';
    const { bridge, ide } = createHarness({
      promptHandler: async ({ prompt }) => {
        seen = prompt;
        return { stopReason: 'end_turn' };
      },
    });
    harnesses.push({ bridge });

    await ide.call('session/prompt', {
      sessionId: 's',
      prompt: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
    });
    expect(seen).toBe('ab');
  });

  it('rejects unknown methods and malformed JSON', async () => {
    const { bridge, ide, input } = createHarness();
    harnesses.push({ bridge });

    const unknown = await ide.call('nope/method');
    expect(unknown.error).toMatchObject({ code: -32601 });

    input.write('this is not json\n');
    const parseError = await ide.next();
    expect(parseError.id).toBeNull();
    expect(parseError.error).toMatchObject({ code: -32700 });
  });

  it('rejects a prompt without a session id', async () => {
    const { bridge, ide } = createHarness();
    harnesses.push({ bridge });
    const response = await ide.call('session/prompt', { prompt: [] });
    expect(response.error).toMatchObject({ code: -32602 });
  });

  it('relays a handler JSON-RPC error code', async () => {
    const { bridge, ide } = createHarness({
      promptHandler: async () => {
        throw new AcpError(-32602, 'bad session');
      },
    });
    harnesses.push({ bridge });

    const response = await ide.call('session/prompt', { sessionId: 'missing', prompt: [] });
    expect(response.error).toEqual({ code: -32602, message: 'bad session' });
  });

  it('rejects an oversized message line', async () => {
    const { bridge, ide, input } = createHarness({ maxMessageBytes: 32 });
    harnesses.push({ bridge });

    input.write('x'.repeat(64));
    const message = await ide.next();
    expect(message.id).toBeNull();
    expect(message.error).toMatchObject({ code: -32700 });
  });

  it('bounds a request that never settles', async () => {
    const { bridge, ide } = createHarness({
      requestTimeoutMs: 20,
      promptHandler: () => new Promise(() => {}),
    });
    harnesses.push({ bridge });

    const response = await ide.call('session/prompt', { sessionId: 's', prompt: [] });
    expect(response.error).toMatchObject({ code: -32001 });
    expect(response.error?.message).toMatch(/timed out/);
  });

  it('cancels an in-flight prompt and reports the stop reason', async () => {
    const { bridge, ide } = createHarness({
      promptHandler: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    harnesses.push({ bridge });

    const id = ide.request('session/prompt', { sessionId: 's', prompt: [] });
    ide.send({ method: 'session/cancel', params: { sessionId: 's' } });
    const response = await ide.responseFor(id);
    expect(response.result).toEqual({ stopReason: 'cancelled', lastMessage: '' });
  });

  it('closes gracefully when the IDE disconnects mid-prompt', async () => {
    let aborted = false;
    const { bridge, ide } = createHarness({
      promptHandler: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('disconnected'));
          });
        }),
    });
    harnesses.push({ bridge });

    ide.request('session/prompt', { sessionId: 's', prompt: [] });
    await ide.close();
    await bridge.closed;
    expect(aborted).toBe(true);
  });

  it('acknowledges shutdown and then closes', async () => {
    const { bridge, ide } = createHarness();
    harnesses.push({ bridge });

    const response = await ide.call('shutdown');
    expect(response.result).toEqual({ ok: true });
    await bridge.closed;
  });
});
