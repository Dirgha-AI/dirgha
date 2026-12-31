import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import type { CommandRunner } from '../../../git/runner.js';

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

describe('dirgha work CLI', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-cli-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('prints help and rejects unknown commands', async () => {
    const cap = captureOutput();
    try {
      const cmd = createWorkSubcommand();
      expect(await cmd.run(['--help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('dirgha work <command>');
      expect(await cmd.run(['bogus'], { cwd: directory })).toBe(1);
      expect(cap.stderr).toContain("Unknown work command 'bogus'");
    } finally {
      cap.restore();
    }
  });

  it('creates, lists and shows local work items', async () => {
    const cap = captureOutput();
    try {
      const cmd = createWorkSubcommand();
      expect(
        await cmd.run(
          ['new', '--title', 'Fix parser', '--description', '## Acceptance\n- [ ] trailing commas parse\n', '--json'],
          { cwd: directory },
        ),
      ).toBe(0);
      const created = JSON.parse(cap.stdout) as { id: string; acceptance: string[] };
      expect(created.id).toBe('local:local-1');
      expect(created.acceptance).toEqual(['trailing commas parse']);

      cap.stdout;
      const listCap = captureOutput();
      try {
        expect(await cmd.run(['list', '--json'], { cwd: directory })).toBe(0);
        const listed = JSON.parse(listCap.stdout) as { items: Array<{ id: string }> };
        expect(listed.items.map((item) => item.id)).toEqual(['local:local-1']);
      } finally {
        listCap.restore();
      }

      const showCap = captureOutput();
      try {
        expect(await cmd.run(['show', 'local-1'], { cwd: directory })).toBe(0);
        expect(showCap.stdout).toContain('# Fix parser');
        expect(showCap.stdout).toContain('- trailing commas parse');
      } finally {
        showCap.restore();
      }
    } finally {
      cap.restore();
    }
  });

  it('starts a work item in dry-run mode without touching git or the tracker', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createWorkSubcommand({ runner });
    const setupCap = captureOutput();
    try {
      await cmd.run(['new', '--title', 'Fix parser', '--description', '## Acceptance\n- [ ] tests pass\n'], { cwd: directory });
    } finally {
      setupCap.restore();
    }
    const cap = captureOutput();
    try {
      expect(await cmd.run(['start', 'local-1', '--json'], { cwd: directory })).toBe(0);
      const result = JSON.parse(cap.stdout) as { dry_run: boolean; branch: string; plan_path: string };
      expect(result.dry_run).toBe(true);
      expect(result.branch).toBe('local-1-fix-parser');
      expect(calls).toHaveLength(0);
      const item = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as {
        items: Array<{ status: string }>;
      };
      expect(item.items[0]!.status).toBe('planned');
    } finally {
      cap.restore();
    }
  });

  it('applies start: writes the plan, creates the branch and moves the item to in_progress', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createWorkSubcommand({ runner });
    const setupCap = captureOutput();
    try {
      await cmd.run(['new', '--title', 'Fix parser', '--description', '## Acceptance\n- [ ] tests pass\n'], { cwd: directory });
    } finally {
      setupCap.restore();
    }
    const cap = captureOutput();
    try {
      expect(await cmd.run(['start', 'local-1', '--apply', '--json'], { cwd: directory })).toBe(0);
      const result = JSON.parse(cap.stdout) as { dry_run: boolean; branch: string; plan_path: string };
      expect(result.dry_run).toBe(false);
      expect(calls).toEqual([['git', 'checkout', '-b', 'local-1-fix-parser', 'main']]);
      const plan = JSON.parse(await readFile(result.plan_path, 'utf8')) as { branch: string; acceptance: string[] };
      expect(plan.branch).toBe('local-1-fix-parser');
      expect(plan.acceptance).toEqual(['tests pass']);
      const item = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as {
        items: Array<{ status: string; comments: Array<{ body: string }> }>;
      };
      expect(item.items[0]!.status).toBe('in_progress');
      expect(item.items[0]!.comments[0]!.body).toContain('local-1-fix-parser');
    } finally {
      cap.restore();
    }
  });

  it('passes --project through to the created item', async () => {
    const cmd = createWorkSubcommand();
    const cap = captureOutput();
    try {
      expect(await cmd.run(['new', '--title', 'Fix parser', '--project', 'Parser', '--json'], { cwd: directory })).toBe(0);
      const item = JSON.parse(cap.stdout) as { project?: string; title: string };
      expect(item.title).toBe('Fix parser');
      expect(item.project).toBe('Parser');
    } finally {
      cap.restore();
    }
  });

  it('links a PR in dry-run and apply modes, and comments', async () => {
    const cmd = createWorkSubcommand();
    const setupCap = captureOutput();
    try {
      await cmd.run(['new', '--title', 'Fix parser'], { cwd: directory });
    } finally {
      setupCap.restore();
    }
    const dryCap = captureOutput();
    try {
      expect(await cmd.run(['link', 'local-1', '--pr', '7', '--json'], { cwd: directory })).toBe(0);
      expect(JSON.parse(dryCap.stdout)).toMatchObject({ dry_run: true, pr: 7, status: 'in_review' });
    } finally {
      dryCap.restore();
    }
    const applyCap = captureOutput();
    try {
      expect(await cmd.run(['link', 'local-1', '--pr', '7', '--apply', '--json'], { cwd: directory })).toBe(0);
      expect(JSON.parse(applyCap.stdout)).toMatchObject({ dry_run: false, pr: 7 });
    } finally {
      applyCap.restore();
    }
    const commentCap = captureOutput();
    try {
      expect(await cmd.run(['comment', 'local-1', '--message', 'receipt attached', '--json'], { cwd: directory })).toBe(0);
      expect(JSON.parse(commentCap.stdout)).toMatchObject({ commented: true });
    } finally {
      commentCap.restore();
    }
    const raw = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as {
      items: Array<{ status: string; comments: Array<{ body: string }> }>;
    };
    expect(raw.items[0]!.status).toBe('in_review');
    expect(raw.items[0]!.comments.map((entry) => entry.body)).toEqual([
      'PR #7 linked to local:local-1.',
      'receipt attached',
    ]);
  });

  it('reports provider configuration', async () => {
    const cap = captureOutput();
    try {
      const cmd = createWorkSubcommand();
      expect(await cmd.run(['providers', '--json'], { cwd: directory })).toBe(0);
      const parsed = JSON.parse(cap.stdout) as { providers: Array<{ source: string; configured: boolean }> };
      expect(parsed.providers.map((entry) => entry.source)).toEqual(['local', 'linear', 'github', 'gitlab']);
      expect(parsed.providers[0]!.configured).toBe(true);
      expect(parsed.providers[3]).toMatchObject({ source: 'gitlab', detail: expect.stringContaining('GITLAB_TOKEN') });
    } finally {
      cap.restore();
    }
  });
});
