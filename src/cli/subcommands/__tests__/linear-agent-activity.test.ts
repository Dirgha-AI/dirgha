import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createLinearAgentSubcommand, createShellSessionHandler } from '../linear-agent.js';

const output: string[] = [];
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    output.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  stdout.mockRestore();
  output.length = 0;
});

function json() {
  return JSON.parse(output.join('')) as Record<string, unknown>;
}

async function run(argv: string[], fetchImpl?: typeof fetch, env: NodeJS.ProcessEnv = {}) {
  return createLinearAgentSubcommand({ env, ...(fetchImpl ? { fetchImpl } : {}) }).run(argv, {});
}

describe('linear-agent activity signals', () => {
  it('previews auth with top-level fields and makes no network request', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    expect(
      await run(
        [
          'activity',
          '--session',
          'session-1',
          '--type',
          'elicitation',
          '--message',
          'Authorize access?',
          '--signal',
          'auth',
          '--url',
          'https://example.com/oauth',
        ],
        fetchImpl,
      ),
    ).toBe(0);
    expect(json()).toEqual({
      dry_run: true,
      operation: 'agentActivityCreate',
      variables: {
        input: {
          agentSessionId: 'session-1',
          content: { type: 'elicitation', body: 'Authorize access?' },
          signal: 'auth',
          signalMetadata: { url: 'https://example.com/oauth' },
        },
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('previews select options and an ordinary response stop acknowledgement', async () => {
    expect(
      await run([
        'activity',
        '--session',
        'session-1',
        '--type',
        'elicitation',
        '--message',
        'Choose',
        '--signal',
        'select',
        '--options',
        'Alpha, Beta',
      ]),
    ).toBe(0);
    expect(json()).toEqual({
      dry_run: true,
      operation: 'agentActivityCreate',
      variables: {
        input: {
          agentSessionId: 'session-1',
          content: { type: 'elicitation', body: 'Choose' },
          signal: 'select',
          signalMetadata: { options: [{ value: 'Alpha' }, { value: 'Beta' }] },
        },
      },
    });
    output.length = 0;
    expect(
      await run([
        'activity',
        '--session',
        'session-1',
        '--type',
        'response',
        '--message',
        'Stopped',
      ]),
    ).toBe(0);
    expect(json()).toEqual({
      dry_run: true,
      operation: 'agentActivityCreate',
      variables: {
        input: {
          agentSessionId: 'session-1',
          content: { type: 'response', body: 'Stopped' },
        },
      },
    });
  });

  it('sends the documented auth input only with explicit --apply', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          data: { agentActivityCreate: { success: true, agentActivity: { id: 'activity-1' } } },
        }),
      );
    }) as unknown as typeof fetch;
    expect(
      await run(
        [
          'activity',
          '--session',
          'session-1',
          '--type',
          'elicitation',
          '--message',
          'Authorize',
          '--signal',
          'auth',
          '--url',
          'https://example.com/oauth',
          '--apply',
        ],
        fetchImpl,
        { LINEAR_API_KEY: 'test-key' },
      ),
    ).toBe(0);
    expect(json()).toMatchObject({ dry_run: false, sent: true });
    expect(requests[0]).toMatchObject({
      variables: {
        input: {
          agentSessionId: 'session-1',
          content: { type: 'elicitation', body: 'Authorize' },
          signal: 'auth',
          signalMetadata: { url: 'https://example.com/oauth' },
        },
      },
    });
  });

  it('validates action and error content fields', async () => {
    expect(
      await run([
        'activity',
        '--session',
        'session-1',
        '--type',
        'action',
        '--action',
        'Read file',
        '--parameter',
        'README.md',
        '--result',
        'Read complete',
      ]),
    ).toBe(0);
    expect(json()).toMatchObject({
      variables: {
        input: {
          content: {
            type: 'action',
            action: 'Read file',
            parameter: 'README.md',
            result: 'Read complete',
          },
        },
      },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const argv of [
      ['activity', '--session', 'session-1', '--type', 'error'],
      ['activity', '--session', 'session-1', '--type', 'action'],
      ['activity', '--session', 'session-1', '--type', 'action', '--action', 'Read file'],
      [
        'activity',
        '--session',
        'session-1',
        '--type',
        'action',
        '--action',
        'Read file',
        '--parameter',
        'x',
        '--message',
        'invalid',
      ],
      [
        'activity',
        '--session',
        'session-1',
        '--type',
        'thought',
        '--message',
        'hello',
        '--action',
        'bad',
      ],
    ]) {
      output.length = 0;
      expect(await run(argv, fetchImpl)).toBe(1);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects invalid signal combinations and apply without credentials without network', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const argv of [
      ['activity', '--session', ' ', '--type', 'thought', '--message', 'hello'],
      ['activity', '--session', 's', '--type', 'unknown', '--message', 'bad'],
      [
        'activity',
        '--session',
        's',
        '--type',
        'response',
        '--message',
        'stopped',
        '--signal',
        'stop',
      ],
      [
        'activity',
        '--session',
        's',
        '--type',
        'elicitation',
        '--message',
        'hello',
        '--signal',
        'auth',
      ],
      [
        'activity',
        '--session',
        's',
        '--type',
        'elicitation',
        '--message',
        'hello',
        '--signal',
        'select',
        '--options',
        ' ',
      ],
      [
        'activity',
        '--session',
        's',
        '--type',
        'thought',
        '--message',
        'hello',
        '--signal',
        'select',
        '--options',
        'one',
      ],
      [
        'activity',
        '--session',
        's',
        '--type',
        'thought',
        '--message',
        'hello',
        '--url',
        'https://example.com',
      ],
      ['activity', '--session', 's', '--type', 'thought', '--message', 'hello', '--options', 'one'],
      [
        'activity',
        '--session',
        's',
        '--type',
        'elicitation',
        '--message',
        'hello',
        '--signal',
        'auth',
        '--url',
        'https://example.com',
        '--apply',
      ],
    ]) {
      expect(await run(argv, fetchImpl)).toBe(1);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('linear-agent shell cancellation', () => {
  it('scrubs credentials and supplies prompt/cwd/session identity', async () => {
    const handler = createShellSessionHandler(
      [
        'printf "%s|%s|%s|%s|%s|%s"',
        '"${LINEAR_API_KEY:-unset}"',
        '"${DIRGHA_LINEAR_PROMPT}"',
        '"${DIRGHA_LINEAR_ISSUE_IDENTIFIER}"',
        '"${DIRGHA_LINEAR_SESSION_ID}"',
        '"${DIRGHA_LINEAR_ACTION}"',
        '"$PWD"',
      ].join(' '),
      { env: {}, timeoutMs: 30_000 },
    );
    const result = await handler({
      sessionId: 'session-1',
      action: 'created',
      prompt: 'Review the implementation',
      issue: { identifier: 'ENG-17', title: 'Signals' },
      cwd: process.cwd(),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    expect(result.summary).toBe(
      'unset|Review the implementation|ENG-17|session-1|created|' + process.cwd(),
    );
  });

  it('terminates the shell process group and its grandchildren on abort', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = createShellSessionHandler(
      `node -e 'setInterval(() => {}, 1000)' & child=$!; trap "kill $child 2>/dev/null" TERM; wait $child`,
      { timeoutMs: 30_000 },
    )({
      sessionId: 'session-1',
      action: 'created',
      prompt: '',
      cwd: process.cwd(),
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toThrow(/stopped/);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('bounds streaming stdout and stderr before the child exits', async () => {
    for (const stream of ['stdout', 'stderr']) {
      const pending = createShellSessionHandler(
        `node -e "process.${stream}.write('x'.repeat(1100000))"`,
        { timeoutMs: 30_000 },
      )({ sessionId: `limit-${stream}`, action: 'created', prompt: '' });
      await expect(pending).rejects.toThrow(/1 MiB limit/);
    }
  }, 12_000);

  it('escalates cancellation for a descendant that ignores SIGTERM', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = createShellSessionHandler(
      `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"`,
      { timeoutMs: 30_000 },
    )({ sessionId: 'session-sigterm', action: 'created', prompt: '', signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toThrow(/stopped/);
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 15_000);

  it('keeps forced termination armed after the shell closes', async () => {
    const controller = new AbortController();
    const directory = await mkdtemp(join(tmpdir(), 'linear-c11-stop-'));
    const pidFile = join(directory, 'child.pid');
    let childPid: number | undefined;
    try {
      const pending = createShellSessionHandler(
        `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" >/dev/null 2>&1 & child=$!; printf '%s' "$child" > '${pidFile}'; trap 'exit 0' TERM; wait "$child"`,
        { timeoutMs: 30_000 },
      )({ sessionId: 'session-closed', action: 'created', prompt: '', signal: controller.signal });
      setTimeout(() => controller.abort(), 100);
      await expect(pending).rejects.toThrow(/stopped/);
      childPid = Number(await readFile(pidFile, 'utf8'));
      expect(Number.isInteger(childPid)).toBe(true);
      await vi.waitFor(
        () => {
          expect(() => process.kill(childPid!, 0)).toThrow();
        },
        { timeout: 5_000, interval: 50 },
      );
    } finally {
      // If the assertion fails, do not leave this test's descendant alive.
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The process has already been reaped.
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);
});
