/**
 * End-to-end CLI coverage for native work project aggregates.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const output: string[] = [];
  const errors: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    output.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    errors.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return output.join('');
    },
    get stderr() {
      return errors.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

type JsonResult = { code: number; data: Record<string, unknown>; stdout: string; stderr: string };
type WorkCommand = ReturnType<typeof createWorkSubcommand>;

async function runJson(cmd: WorkCommand, args: string[], cwd: string): Promise<JsonResult> {
  const captured = captureOutput();
  try {
    const code = await cmd.run(args, { cwd });
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(captured.stdout) as Record<string, unknown>;
    } catch {
      // Text-mode commands and validation failures intentionally have no JSON.
    }
    return { code, data, stdout: captured.stdout, stderr: captured.stderr };
  } finally {
    captured.restore();
  }
}

describe('dirgha work project', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-project-cli-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('runs the milestone, update, health, document and issue-link workflow', async () => {
    const cmd = createWorkSubcommand();
    const project = await runJson(
      cmd,
      [
        'project',
        'create',
        '--name',
        'Parser',
        '--status',
        'started',
        '--health',
        'on_track',
        '--target-date',
        '2027-01-15',
        '--json',
      ],
      directory,
    );
    expect(project).toMatchObject({ code: 0, data: { id: 'project-1', health: 'on_track' } });
    await runJson(cmd, ['new', '--title', 'Implement parser', '--json'], directory);

    const linked = await runJson(cmd, ['project', 'link', 'Parser', 'local-1', '--json'], directory);
    expect(linked.data).toMatchObject({ id: 'local:local-1', project: 'Parser' });
    const milestone = await runJson(
      cmd,
      [
        'project',
        'milestone',
        'create',
        'Parser',
        '--name',
        'Parser core',
        '--target-date',
        '2027-01-08',
        '--json',
      ],
      directory,
    );
    expect(milestone.data).toMatchObject({ id: 'milestone-1', status: 'planned', targetDate: '2027-01-08' });
    const completed = await runJson(
      cmd,
      ['project', 'milestone', 'update', 'Parser', 'milestone-1', '--status', 'completed', '--target-date', 'none', '--json'],
      directory,
    );
    expect(completed.data).toMatchObject({ id: 'milestone-1', status: 'completed' });
    expect(completed.data.targetDate).toBeUndefined();
    expect(completed.data.completedAt).toBeTypeOf('string');
    const milestones = await runJson(cmd, ['project', 'milestone', 'list', 'Parser', '--json'], directory);
    expect(milestones.data).toMatchObject({ project: 'project-1', milestones: [{ id: 'milestone-1', status: 'completed' }] });

    const risk = await runJson(
      cmd,
      ['project', 'post-update', 'Parser', '--body', 'Blocked on the parser corpus', '--health', 'at_risk', '--json'],
      directory,
    );
    expect(risk.data).toMatchObject({ id: 'project-update-1', health: 'at_risk', body: 'Blocked on the parser corpus' });
    await runJson(
      cmd,
      ['project', 'post-update', 'Parser', '--body', 'Corpus fixed', '--health', 'on_track', '--json'],
      directory,
    );
    const updates = await runJson(cmd, ['project', 'updates', 'Parser', '--json'], directory);
    expect(updates.data).toMatchObject({
      project: 'project-1',
      updates: [{ health: 'at_risk' }, { health: 'on_track' }],
    });

    const document = await runJson(
      cmd,
      ['project', 'doc', 'create', 'Parser', '--title', 'Design', '--content', '# Design\n\nOffline.', '--json'],
      directory,
    );
    expect(document.data).toMatchObject({ id: 'document-1', title: 'Design', content: '# Design\n\nOffline.' });
    const edited = await runJson(
      cmd,
      ['project', 'document', 'update', 'Parser', 'Design', '--title', 'Architecture', '--content', '# Architecture\n', '--json'],
      directory,
    );
    expect(edited.data).toMatchObject({ id: 'document-1', title: 'Architecture', content: '# Architecture\n' });
    const shownDocument = await runJson(cmd, ['project', 'doc', 'show', 'Parser', 'Architecture', '--json'], directory);
    expect(shownDocument.data).toMatchObject({ id: 'document-1', title: 'Architecture' });

    const shown = await runJson(cmd, ['project', 'show', 'Parser', '--json'], directory);
    expect(shown.code).toBe(0);
    expect(shown.data).toMatchObject({
      project: { id: 'project-1', health: 'on_track', targetDate: '2027-01-15' },
      progress: { total: 1, done: 0, open: 1, percent: 0 },
      items: [{ id: 'local:local-1', project: 'Parser' }],
      milestones: [{ id: 'milestone-1', status: 'completed' }],
      updates: [{ health: 'at_risk' }, { health: 'on_track' }],
      documents: [{ id: 'document-1', title: 'Architecture' }],
    });

    const cleared = await runJson(
      cmd,
      ['project', 'update', 'Parser', '--health', 'none', '--target-date', 'none', '--json'],
      directory,
    );
    expect(cleared.code).toBe(0);
    expect(cleared.data.health).toBeUndefined();
    expect(cleared.data.targetDate).toBeUndefined();
    const unlink = await runJson(cmd, ['project', 'unlink', 'Parser', 'local-1', '--json'], directory);
    expect(unlink.data.project).toBeUndefined();
    expect(unlink.code).toBe(0);
    const unlinkedView = await runJson(cmd, ['project', 'show', 'Parser', '--json'], directory);
    expect(unlinkedView.data.items).toEqual([]);
  });

  it('reports invalid input without writing partial project data', async () => {
    const cmd = createWorkSubcommand();
    await runJson(cmd, ['project', 'create', '--name', 'Parser', '--json'], directory);
    const bareHealth = await runJson(cmd, ['project', 'update', 'Parser', '--health', '--json'], directory);
    expect(bareHealth.code).toBe(1);
    expect(bareHealth.stderr).toContain('work project --health requires a value');
    expect((await runJson(cmd, ['project', 'show', 'Parser', '--json'], directory)).data.project).not.toHaveProperty(
      'health',
    );
    await runJson(cmd, ['project', 'create', '--name', 'Another', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'Existing membership', '--project', 'Parser', '--json'], directory);
    const moved = await runJson(cmd, ['project', 'link', 'Another', 'local-1', '--json'], directory);
    expect(moved.code).toBe(1);
    expect(moved.stderr).toContain("belongs to project 'Parser'");
    expect(moved.stderr).toContain('Unlink it');
    expect((await runJson(cmd, ['show', 'local-1', '--json'], directory)).data.project).toBe('Parser');
    expect((await runJson(cmd, ['project', 'unlink', 'Parser', 'local-1', '--json'], directory)).code).toBe(0);
    expect((await runJson(cmd, ['project', 'link', 'Another', 'local-1', '--json'], directory)).data.project).toBe(
      'Another',
    );
    const invalid = await runJson(
      cmd,
      ['project', 'post-update', 'Parser', '--body', 'Not real health', '--health', 'done', '--json'],
      directory,
    );
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("Unknown project health 'done'");
    const updates = await runJson(cmd, ['project', 'updates', 'Parser', '--json'], directory);
    expect(updates.data.updates).toEqual([]);
    const missing = await runJson(cmd, ['project', 'link', 'Parser', 'local-99', '--json'], directory);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Local work item 'local-99' not found");

    const bareStatus = await runJson(
      cmd,
      ['project', 'milestone', 'create', 'Parser', '--name', 'Unguarded', '--status', '--json'],
      directory,
    );
    expect(bareStatus.code).toBe(1);
    expect(bareStatus.stderr).toContain('work project milestone --status requires a value');
    expect((await runJson(cmd, ['project', 'milestone', 'list', 'Parser', '--json'], directory)).data.milestones).toEqual(
      [],
    );
    await runJson(cmd, ['project', 'doc', 'create', 'Parser', '--title', 'Design', '--json'], directory);
    const beforeEdit = await runJson(cmd, ['project', 'doc', 'show', 'Parser', 'Design', '--json'], directory);
    expect(beforeEdit.code).toBe(0);
    const emptyEdit = await runJson(cmd, ['project', 'doc', 'update', 'Parser', 'Design', '--json'], directory);
    expect(emptyEdit.code).toBe(1);
    expect(emptyEdit.stderr).toContain('work project doc update requires --title or --content');
    const afterEdit = await runJson(cmd, ['project', 'doc', 'show', 'Parser', 'Design', '--json'], directory);
    expect(afterEdit.data.updatedAt).toBe(beforeEdit.data.updatedAt);

    const helpCapture = captureOutput();
    try {
      expect(await cmd.run(['--help'], { cwd: directory })).toBe(0);
      expect(helpCapture.stdout).toContain('project milestone create');
      expect(helpCapture.stdout).toContain('project doc create');
      expect(helpCapture.stdout).toContain('project link|unlink');
    } finally {
      helpCapture.restore();
    }
  });
});
