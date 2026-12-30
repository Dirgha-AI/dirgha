import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLinearAgentSubcommand, createShellSessionHandler } from '../linear-agent.js';
import { signLinearWebhook } from '../../../integrations/linear-agent.js';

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
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const SECRET = 'cli-webhook-secret';
const NOW = 1_800_000_000_000;

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'AgentSessionEvent',
    action: 'created',
    webhookTimestamp: NOW,
    agentSession: {
      id: 'session-1',
      issue: { id: 'issue-1', identifier: 'ENG-123', title: 'Fix checkout' },
      promptContext: '<issue identifier="ENG-123">Fix checkout</issue>',
    },
    ...overrides,
  });
}

describe('dirgha linear-agent CLI', () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-linear-agent-'));
    output = captureOutput();
  });

  afterEach(async () => {
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('verifies a signed payload offline', async () => {
    const body = payload();
    const bodyPath = join(dir, 'payload.json');
    await writeFile(bodyPath, body, 'utf8');
    const sub = createLinearAgentSubcommand({ env: { LINEAR_WEBHOOK_SECRET: SECRET } });
    const code = await sub.run(
      ['verify', '--body', bodyPath, '--signature', signLinearWebhook(body, SECRET), '--now', String(NOW), '--json'],
      {},
    );
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      valid: true,
      type: 'AgentSessionEvent',
      action: 'created',
      session_id: 'session-1',
      issue_identifier: 'ENG-123',
      handled: true,
    });
  });

  it('rejects a bad signature, stale timestamp and missing secret', async () => {
    const body = payload();
    const bodyPath = join(dir, 'payload.json');
    await writeFile(bodyPath, body, 'utf8');
    const sub = createLinearAgentSubcommand({ env: { LINEAR_WEBHOOK_SECRET: SECRET } });

    const badSig = await sub.run(
      ['verify', '--body', bodyPath, '--signature', '0'.repeat(64), '--now', String(NOW), '--json'],
      {},
    );
    expect(badSig).toBe(1);
    expect(JSON.parse(output.stdout.trim().split('\n').pop() ?? '')).toEqual({ valid: false, error: 'invalid_signature' });

    const stale = await sub.run(
      ['verify', '--body', bodyPath, '--signature', signLinearWebhook(body, SECRET), '--now', String(NOW + 120_000), '--json'],
      {},
    );
    expect(stale).toBe(1);
    expect(JSON.parse(output.stdout.trim().split('\n').pop() ?? '')).toEqual({ valid: false, error: 'stale_timestamp' });

    const noSecret = createLinearAgentSubcommand({ env: {} });
    const missing = await noSecret.run(['verify', '--body', bodyPath, '--signature', 'abc'], {});
    expect(missing).toBe(1);
    expect(output.stderr).toContain('Missing webhook signing secret');
  });

  it('reports help and unknown commands', async () => {
    const sub = createLinearAgentSubcommand({ env: {} });
    expect(await sub.run(['--help'], {})).toBe(0);
    expect(output.stdout).toContain('dirgha linear-agent');
    expect(await sub.run(['nope'], {})).toBe(1);
    expect(output.stderr).toContain("Unknown linear-agent command 'nope'");
  });

  it('refuses to serve without a secret or Linear credentials', async () => {
    const noSecret = createLinearAgentSubcommand({ env: {} });
    expect(await noSecret.run(['serve'], {})).toBe(1);
    expect(output.stderr).toContain('Missing webhook signing secret');

    const noCreds = createLinearAgentSubcommand({ env: { LINEAR_WEBHOOK_SECRET: SECRET } });
    expect(await noCreds.run(['serve', '--port', '0'], {})).toBe(1);
    expect(output.stderr).toContain('Missing Linear credentials');

    const badPort = createLinearAgentSubcommand({ env: { LINEAR_WEBHOOK_SECRET: SECRET } });
    expect(await badPort.run(['serve', '--dry-run', '--port', '99999'], {})).toBe(1);
    expect(output.stderr).toContain('--port must be an integer');
  });

  it('dry-runs issue session creation without credentials or a fabricated session id', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({ env: {}, fetchImpl });
    const code = await sub.run(['create', '--issue', 'ENG-123', '--dry-run', '--json'], {});
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      event: 'session_create',
      dry_run: true,
      mutation: 'agentSessionCreateOnIssue',
      input: { issueId: 'ENG-123' },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('honors --dry-run=true even when credentials are configured', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({ env: { LINEAR_ACCESS_TOKEN: 'token-1' }, fetchImpl });
    expect(await sub.run(['create', '--issue', 'ENG-123', '--dry-run=true', '--json'], {})).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({ event: 'session_create', dry_run: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['--dryr-un', '--dryr-un=true', '--dry-run=yes'])(
    'rejects an unsafe or unsupported create option before any request: %s',
    async (option) => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const sub = createLinearAgentSubcommand({ env: { LINEAR_ACCESS_TOKEN: 'token-1' }, fetchImpl });
      expect(await sub.run(['create', '--issue', 'ENG-123', option], {})).toBe(1);
      expect(output.stderr).toMatch(/Unknown option|--dry-run must be true or false/);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('creates a session on a root comment through the authenticated client', async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      return new Response(
        JSON.stringify({
          data: { agentSessionCreateOnComment: { success: true, agentSession: { id: 'session-new' } } },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({ env: { LINEAR_ACCESS_TOKEN: 'token-1' }, fetchImpl });
    const code = await sub.run(['create', '--comment', 'comment-uuid', '--dry-run=false', '--json'], {});
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      event: 'session_created',
      mutation: 'agentSessionCreateOnComment',
      session_id: 'session-new',
      input: { commentId: 'comment-uuid' },
    });
    expect(calls).toHaveLength(1);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer token-1');
    const request = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: { commentId: string } };
    };
    expect(request.query).toContain('agentSessionCreateOnComment');
    expect(request.variables).toEqual({ input: { commentId: 'comment-uuid' } });
  });

  it('requires one creation target and credentials for a real mutation', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({ env: { LINEAR_ACCESS_TOKEN: 'token-1' }, fetchImpl });
    expect(await sub.run(['create'], {})).toBe(1);
    expect(output.stderr).toContain('requires exactly one of --issue');
    expect(await sub.run(['create', '--issue', 'ENG-123', '--comment', 'comment-uuid'], {})).toBe(1);
    expect(output.stderr).toContain('requires exactly one of --issue');
    expect(fetchImpl).not.toHaveBeenCalled();

    const noCreds = createLinearAgentSubcommand({ env: {}, fetchImpl });
    expect(await noCreds.run(['create', '--issue', 'ENG-123'], {})).toBe(1);
    expect(output.stderr).toContain('Missing Linear credentials');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('createShellSessionHandler', () => {
  it('passes session context through the environment and extracts a PR URL', async () => {
    const handler = createShellSessionHandler(
      'printf "%s|%s|%s" "$DIRGHA_LINEAR_ISSUE_IDENTIFIER" "$DIRGHA_LINEAR_ACTION" "$DIRGHA_LINEAR_PROMPT"; printf " https://github.com/Dirgha-AI/dirgha/pull/42"',
      { env: { PATH: process.env.PATH ?? '' } },
    );
    const outcome = await handler({
      sessionId: 'session-1',
      action: 'prompted',
      issue: { id: 'issue-1', identifier: 'ENG-123', title: 'Fix checkout' },
      prompt: 'Add a regression test',
    });
    expect(outcome.summary).toContain('ENG-123|prompted|Add a regression test');
    expect(outcome.prUrl).toBe('https://github.com/Dirgha-AI/dirgha/pull/42');
  });

  it('strips Linear credentials and the webhook secret from the child environment', async () => {
    const handler = createShellSessionHandler(
      'printf "%s|%s|%s" "${LINEAR_API_KEY:-none}" "${LINEAR_WEBHOOK_SECRET:-none}" "${DIRGHA_LINEAR_ISSUE_IDENTIFIER:-none}"',
      {
        env: {
          PATH: process.env.PATH ?? '',
          LINEAR_API_KEY: 'secret-key',
          LINEAR_ACCESS_TOKEN: 'secret-token',
          LINEAR_WEBHOOK_SECRET: 'secret-webhook',
        },
      },
    );
    const outcome = await handler({
      sessionId: 'session-3',
      action: 'created',
      issue: { identifier: 'ENG-9' },
      prompt: '',
    });
    expect(outcome.summary).toBe('none|none|ENG-9');
  });

  it('falls back to a default summary when the command prints nothing', async () => {
    const handler = createShellSessionHandler('true', { env: { PATH: process.env.PATH ?? '' } });
    const outcome = await handler({
      sessionId: 'session-2',
      action: 'created',
      issue: { identifier: 'ENG-7' },
      prompt: '',
    });
    expect(outcome.summary).toBe('Dirgha finished ENG-7.');
    expect(outcome.prUrl).toBeUndefined();
  });
});
