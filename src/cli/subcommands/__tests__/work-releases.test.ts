// Licensed under the Apache License, Version 2.0.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkItemProvider } from '../../../work/index.js';
import { tmpdir } from 'node:os';
import { createWorkSubcommand } from '../work.js';
import type { WorkItem, WorkRelease } from '../../../work/index.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((value: unknown) => (out.push(String(value)), true));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((value: unknown) => {
    err.push(String(value));
    return true;
  });
  return { out: () => out.join(''), err: () => err.join(''), restore: () => { stdout.mockRestore(); stderr.mockRestore(); } };
}

describe('work release pipelines CLI', () => {
  let cwd: string;
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'dirgha-work-releases-')); });
  afterEach(async () => { vi.restoreAllMocks(); await rm(cwd, { recursive: true, force: true }); });

  async function run(args: string[]) {
    const output = capture();
    const code = await createWorkSubcommand().run(args, { cwd });
    const result = { code, stdout: output.out(), stderr: output.err() };
    output.restore();
    return result;
  }

  it('guards writes, links issues, drives numbered cycles and rolls forward only open issues', async () => {
    const dry = await run(['release', 'create', '--name', '12', '--release-pipeline', 'Production', '--release-version', '1.2.0', '--target-date', '2027-01-01', '--json']);
    expect(dry.code, JSON.stringify(dry)).toBe(0);
    expect(JSON.parse(dry.stdout).dry_run).toBe(true);
    const created = await run(['release', 'create', '--name', '12', '--release-pipeline', 'Production', '--release-version', '1.2.0', '--target-date', '2027-01-01', '--apply', '--json']);
    expect(created.code, JSON.stringify(created)).toBe(0);
    expect((JSON.parse(created.stdout).release as WorkRelease).pipeline.type).toBe('scheduled');

    // Legacy-style new/add operate on release links, not a private parallel item model.
    expect((await run(['new', '--title', 'Already shipped', '--cycle', '12', '--status', 'done', '--json'])).code).toBe(0);
    expect((await run(['new', '--title', 'Fix parser crash', '--cycle', '12', '--label', 'bug', '--json'])).code).toBe(0);
    expect((await run(['new', '--title', 'Still open', '--json'])).code).toBe(0);
    expect((await run(['new', '--title', 'Unrelated', '--json'])).code).toBe(0);
    const add = await run(['cycle', 'add', 'local-3', '--cycle', '12', '--json']);
    expect(add.code, JSON.stringify(add)).toBe(0);
    const added = JSON.parse(add.stdout) as WorkItem & { changed?: boolean };
    expect(added.changed).toBe(true);
    // Unknown release names keep the existing legacy-cycle error; a matching
    // release must not be written as an absent placeholder.
    const unknown = await run(['new', '--title', 'Not linked', '--cycle', 'Unknown release']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('not found');
    expect(JSON.parse((await run(['show', 'local-3', '--json'])).stdout).releases[0].id).toBe('release-1');
    expect((await run(['show', 'local-2'])).stdout).toContain('Releases:** Production/12');

    for (const args of [
      ['list', '--release', '12', '--json'],
      ['list', '--cycle', '12', '--json'],
      ['list', '--release-pipeline', 'Production', '--release-stage', 'planned', '--json'],
    ]) {
      const result = await run(args);
      expect(result.code, JSON.stringify(result)).toBe(0);
      expect((JSON.parse(result.stdout).items as WorkItem[]).map((item) => item.id)).toEqual(['local:local-1', 'local:local-2', 'local:local-3']);
    }
    expect((JSON.parse((await run(['list', '--release-stage', 'completed', '--json'])).stdout).items)).toEqual([]);
    expect((JSON.parse((await run(['release', 'show', 'Production/12', '--json'])).stdout).items)).toHaveLength(3);

    const edit = await run(['update', 'local-4', '--release', '12', '--json']);
    expect(edit.code, JSON.stringify(edit)).toBe(0);
    expect((JSON.parse(edit.stdout) as WorkItem).releases).toHaveLength(1);
    const unlink = await run(['release', 'unlink', 'local-4', '--release', '12', '--json']);
    expect(unlink.code, JSON.stringify(unlink)).toBe(0);
    expect(JSON.parse(unlink.stdout).dry_run).toBe(true);
    const cleared = await run(['update', 'local-4', '--clear-releases', '--json']);
    expect(cleared.code, JSON.stringify(cleared)).toBe(0);
    expect((JSON.parse(cleared.stdout) as WorkItem).releases).toBeUndefined();
    const shownAfterClear = JSON.parse((await run(['show', 'local-4', '--json'])).stdout) as WorkItem;
    expect(shownAfterClear.releases).toBeUndefined();

    expect((await run(['release', 'create', '--name', 'Preview', '--release-pipeline', 'Staging', '--apply', '--json'])).code).toBe(0);
    expect((await run(['new', '--title', 'Two pipelines', '--release', '12', '--release', 'Preview', '--json'])).code).toBe(0);
    expect((JSON.parse((await run(['show', 'local-5', '--json'])).stdout) as WorkItem).releases).toHaveLength(2);
    expect((await run(['update', 'local-4', '--release', '12', '--release', 'Preview', '--json'])).code).toBe(0);
    expect((JSON.parse((await run(['show', 'local-4', '--json'])).stdout) as WorkItem).releases).toHaveLength(2);
    expect((JSON.parse((await run(['list', '--release-pipeline', 'Staging', '--json'])).stdout).items as WorkItem[])).toHaveLength(2);
    expect(JSON.parse((await run(['list', '--release-pipeline', 'Staging', '--release-stage', 'completed', '--json'])).stdout).items).toEqual([]);
    expect((await run(['update', 'local-4', '--release', '12', '--json'])).code).toBe(0);
    expect((JSON.parse((await run(['show', 'local-4', '--json'])).stdout) as WorkItem).releases).toHaveLength(1);
    const missingRelease = await run(['release', 'link', 'local-4', '--release']);
    expect(missingRelease.code).toBe(1);
    expect(missingRelease.stderr).toContain('--release requires a release reference');
    expect((JSON.parse((await run(['show', 'local-4', '--json'])).stdout) as WorkItem).releases).toHaveLength(1);

    const start = await run(['start', 'local-2', '--json']);
    expect(start.code).toBe(0);
    expect(JSON.parse(start.stdout).plan.work_item.releases[0].pipeline.name).toBe('Production');
    expect(JSON.parse(start.stdout).branch).toContain('release-1-2-0');

    // As with the legacy-cycle example, done shipped work stays behind; the
    // repeated rollover moves just the remaining open issue to the new release.
    expect((await run(['release', 'complete', '12', '--apply', '--json'])).code).toBe(0);
    const stayed = JSON.parse((await run(['show', 'local-1', '--json'])).stdout) as WorkItem;
    const moved = JSON.parse((await run(['show', 'local-3', '--json'])).stdout) as WorkItem;
    expect(stayed.releases?.map((entry) => entry.id)).toEqual(['release-1']);
    expect(moved.releases?.map((entry) => entry.id)).toEqual(['release-3']);
    expect((JSON.parse((await run(['show', 'local-2', '--json'])).stdout) as WorkItem).releases?.map((entry) => entry.id)).toEqual(['release-3']);
    expect((await run(['release', 'link', 'local-4', '--release', '12', '--apply', '--json'])).code).toBe(1);
    expect((await run(['release', 'complete', 'release-3', '--apply', '--json'])).code).toBe(0);
    expect((JSON.parse((await run(['show', 'local-3', '--json'])).stdout) as WorkItem).releases?.map((entry) => entry.id)).toEqual(['release-4']);
    expect((JSON.parse((await run(['show', 'local-2', '--json'])).stdout) as WorkItem).releases?.map((entry) => entry.id)).toEqual(['release-4']);
    expect((await run(['show', 'local-3', '--json'])).stdout).toContain('release-1');
    expect((await run(['release', 'complete', 'release-1', '--apply', '--json'])).code).toBe(0);
    expect((await run(['show', 'local-3', '--json'])).stdout).toContain('release-3');
    expect(JSON.parse(await readFile(join(cwd, '.dirgha/work/items.json'), 'utf8')).version).toBe(1);
  });

  it('rejects remote lifecycle emulation without making a network request', async () => {
    let requests = 0;
    const command = createWorkSubcommand({
      createProvider: (options) => createWorkItemProvider({
        ...options,
        linear: {
          apiKey: 'test-token',
          fetchImpl: async () => {
            requests += 1;
            throw new Error('Remote mutation emulation must not issue a request');
          },
        },
      }),
    });
    const output = capture();
    const code = await command.run(['release', 'complete', 'release-uuid-1', '--provider', 'linear', '--apply'], { cwd });
    expect(code).toBe(1);
    expect(output.err()).toContain('only supported by the local provider');
    expect(requests).toBe(0);
    output.restore();
  });
});
