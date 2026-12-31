import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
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
    clear: () => {
      out.length = 0;
      err.length = 0;
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const ISSUE = {
  id: 9001,
  iid: 12,
  title: 'Fix parser edge case',
  description: 'Crash on empty input',
  state: 'opened',
  labels: ['status::in_review'],
  assignees: [{ name: 'Salik Shah' }],
  web_url: 'https://gitlab.example.com/group/project/-/issues/12',
  updated_at: '2026-12-30T10:00:00.000Z',
};

describe('dirgha work with the gitlab provider', () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;
  const sub = createWorkSubcommand();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-work-gitlab-'));
    output = captureOutput();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('lists issues from GitLab with the configured token and base URL', async () => {
    vi.stubEnv('GITLAB_TOKEN', 'glpat-test');
    vi.stubEnv('GITLAB_URL', 'https://gl.example.com');
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
        return { ok: true, status: 200, text: async () => JSON.stringify([ISSUE]) } as unknown as Response;
      }),
    );
    const code = await sub.run(['list', '--provider', 'gitlab', '--repo', 'group/project', '--json'], { cwd: dir });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.stdout) as { provider: string; items: Array<{ id: string; status: string; source: string }> };
    expect(parsed.provider).toBe('gitlab');
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({ id: 'gitlab:group/project#12', status: 'in_review', source: 'gitlab' });
    expect(calls[0]!.url).toBe('https://gl.example.com/api/v4/projects/group%2Fproject/issues?per_page=25&state=all&order_by=updated_at');
    expect(calls[0]!.headers['PRIVATE-TOKEN']).toBe('glpat-test');
  });

  it('shows a gitlab-prefixed item without --repo and reports gitlab in work providers', async () => {
    vi.stubEnv('GITLAB_TOKEN', 'glpat-test');
    vi.stubEnv('GITLAB_PROJECT', '');
    vi.stubEnv('DIRGHA_WORK_REPO', 'owner/github-repo');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(ISSUE) }) as unknown as Response),
    );
    const shown = await sub.run(['show', 'gitlab:group/project#12', '--json'], { cwd: dir });
    expect(shown).toBe(0);
    const item = JSON.parse(output.stdout) as { id: string; title: string };
    expect(item).toMatchObject({ id: 'gitlab:group/project#12', title: 'Fix parser edge case' });

    output.clear();
    const providers = await sub.run(['providers', '--json'], { cwd: dir });
    expect(providers).toBe(0);
    const list = JSON.parse(output.stdout) as { providers: Array<{ source: string; configured: boolean }> };
    expect(list.providers.find((entry) => entry.source === 'gitlab')).toMatchObject({ configured: false });

    vi.stubEnv('GITLAB_PROJECT', 'group/project');
    output.clear();
    expect(await sub.run(['providers', '--json'], { cwd: dir })).toBe(0);
    const configured = JSON.parse(output.stdout) as { providers: Array<{ source: string; configured: boolean }> };
    expect(configured.providers.find((entry) => entry.source === 'gitlab')).toMatchObject({ configured: true });
  });

  it('names gitlab in the unknown-provider error and requires --repo for gitlab', async () => {
    vi.stubEnv('GITLAB_PROJECT', '');
    vi.stubEnv('DIRGHA_WORK_REPO', '');
    const missingRepo = await sub.run(['list', '--provider', 'gitlab'], { cwd: dir });
    expect(missingRepo).toBe(1);
    expect(output.stderr).toContain('GitLab provider requires --repo group/project');

    output.clear();
    const bad = await sub.run(['list', '--provider', 'bitbucket'], { cwd: dir });
    expect(bad).toBe(1);
    expect(output.stderr).toContain('Use local, linear, github or gitlab.');
  });
});
