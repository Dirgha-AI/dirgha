// Licensed under the Apache License, Version 2.0.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalProvider, workItemToMarkdown, type WorkItem } from '../index.js';
import { LocalReleaseRepository } from '../local-releases.js';

describe('LocalReleaseRepository and local issue links', () => {
  let cwd: string;
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'dirgha-local-releases-')); });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it('links issues, renders release metadata and requires compound filters on the same release', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: '1.0', pipeline: 'Production', version: '1.0.0', targetDate: '2027-01-15' });
    const other = await provider.createRelease!({ name: '2.0', pipeline: 'Staging' });
    const first = await provider.create({ title: 'First', releases: ['Production/1.0', other.id], status: 'done' });
    const second = await provider.create({ title: 'Second', releases: ['local:release-1'] });
    await provider.update(second.id, { releases: [release.id, release.id] });
    expect(release.pipeline).toMatchObject({ id: 'production', type: 'scheduled', rolloverIssuesOnCompletion: true });
    expect(first.releases?.map((entry) => entry.id)).toEqual(['release-1', 'release-2']);
    expect((await provider.list({ release: other.id })).map((item) => item.externalId)).toEqual(['local-1']);
    expect(await provider.list({ releasePipeline: 'production', releaseStage: 'completed' })).toHaveLength(0);
    expect(workItemToMarkdown(await provider.get(first.id))).toContain('Production/1.0 [Planned]');
    await provider.transitionRelease!(other.id, 'completed', { rollover: false });
    // Production remains planned: a completed Staging link cannot satisfy this.
    expect(await provider.list({ releasePipeline: 'production', releaseStage: 'completed' })).toHaveLength(0);
    const store = JSON.parse(await readFile(join(cwd, '.dirgha/work/items.json'), 'utf8'));
    expect(store.version).toBe(1);
    expect(store.items.map((item: WorkItem) => item.title)).toEqual(['First', 'Second']);
  });

  it('rolls open issues forward repeatedly and preserves terminal work', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: '2026.12', pipeline: 'Production' });
    await provider.create({ title: 'Done', status: 'done', releases: [release.id] });
    await provider.create({ title: 'Canceled', status: 'canceled', releases: [release.id] });
    await provider.create({ title: 'Review', status: 'in_review', releases: [release.id] });
    await provider.create({ title: 'Open', releases: [release.id] });
    await provider.transitionRelease!(release.id, 'started');
    const completed = await provider.transitionRelease!(release.id, 'completed');
    expect(completed.movedIssues).toEqual(['local:local-3', 'local:local-4']);
    expect(completed.rollover).toMatchObject({ name: '2026.12 (rollover)', stage: { type: 'planned' } });
    expect((await provider.get('local-1')).releases?.[0]?.id).toBe(release.id);
    expect((await provider.get('local-2')).releases?.[0]?.id).toBe(release.id);
    expect((await provider.get('local-3')).releases?.[0]?.id).toBe(completed.rollover!.id);
    expect((await provider.get('local-4')).releases?.[0]?.id).toBe(completed.rollover!.id);
    await expect(provider.update('local-4', { releases: [release.id] })).rejects.toThrow('cannot be linked');
    await expect(provider.transitionRelease!(release.id, 'canceled')).rejects.toThrow('already completed');
    await expect(provider.transitionRelease!(release.id, 'completed')).resolves.toMatchObject({ release: { id: release.id }, movedIssues: [] });
    expect(await provider.listReleases!()).toHaveLength(2);
    expect(await provider.listReleases!({ pipeline: 'production', stage: 'completed' })).toHaveLength(1);
    const next = await provider.transitionRelease!(completed.rollover!.id, 'completed');
    expect(next.rollover?.name).toBe('2026.12 (rollover 2)');
    expect(next.movedIssues).toEqual(['local:local-3', 'local:local-4']);
  });

  it('unlinks explicitly, supports no rollover and rejects malformed release data', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: 'One', pipeline: 'Production' });
    const item = await provider.create({ title: 'Attached', releases: [release.id] });
    await provider.update(item.id, { releases: [] });
    expect((await provider.get(item.id)).releases).toBeUndefined();
    await expect(provider.update(item.id, { releases: ['missing'] })).rejects.toThrow("Release 'missing' not found");
    expect((await provider.get(item.id)).releases).toBeUndefined();
    await provider.update(item.id, { releases: [release.id] });
    const result = await provider.transitionRelease!(release.id, 'completed', { rollover: false });
    expect(result.rollover).toBeUndefined();
    expect((await provider.get(item.id)).releases?.[0]?.id).toBe(release.id);
    await writeFile(join(cwd, '.dirgha/work/releases.json'), '{"version":1,"pipelines":"wrong"}', 'utf8');
    await expect(provider.listReleases!()).rejects.toThrow('Malformed release store');
    await expect(provider.get(item.id)).rejects.toThrow('Malformed release store');
  });

  it('does not advance a release when the item save fails', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: 'One', pipeline: 'Production' });
    const item = await provider.create({ title: 'Attached', releases: [release.id] });
    const repository = new LocalReleaseRepository(cwd);
    await expect(repository.transition(release.id, 'completed', [item], async () => {
      throw new Error('read-only item store');
    })).rejects.toThrow('read-only item store');
    expect((await provider.getRelease!(release.id)).stage.type).toBe('planned');
    expect((await provider.get(item.id)).releases?.[0]?.id).toBe(release.id);
  });

  it('restores original item links when the release-store write fails', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: 'One', pipeline: 'Production' });
    const original = await provider.create({ title: 'Attached', releases: [release.id] });
    const item = { ...original, releases: [...(original.releases ?? [])] };
    const repository = new LocalReleaseRepository(cwd);
    const captures: WorkItem[][] = [];
    const writes: unknown[] = [];
    (repository as unknown as { write(store: unknown): Promise<void> }).write = async (store: unknown) => {
      writes.push(store);
      throw new Error('read-only release store');
    };
    await expect(repository.transition(release.id, 'completed', [item], async (items: WorkItem[]) => {
      captures.push(structuredClone(items));
    })).rejects.toThrow('read-only release store');
    expect(writes).toHaveLength(1);
    expect(captures).toHaveLength(2);
    expect(captures[1]![0]!.releases?.map((entry) => entry.id)).toEqual([release.id]);
    expect((await provider.getRelease!(release.id)).stage.type).toBe('planned');
    expect((await provider.get(item.id)).releases?.[0]?.id).toBe(release.id);
  });

  it('keeps legacy numeric cycles authoritative and rejects ID/name collisions', async () => {
    const provider = createLocalProvider({ cwd });
    const legacy = await provider.createCycle!({ name: '12', startDate: '2026-12-01', endDate: '2026-12-15' });
    const release = await provider.createRelease!({ name: '12', pipeline: 'Production' });
    const item = await provider.create({ title: 'Legacy', cycle: '12' });
    expect(item.cycle).toBe(legacy.id);
    expect(item.releases).toBeUndefined();
    expect(await provider.list({ cycle: '12', releasePipeline: 'production' })).toEqual([]);
    expect((await provider.list({ cycle: '12' })).map((entry) => entry.id)).toEqual([item.id]);
    const explicit = await provider.create({ title: 'Versioned', releases: ['12'] });
    expect(explicit.cycle).toBeUndefined();
    expect(explicit.releases?.[0]?.id).toBe(release.id);
    await expect(provider.createRelease!({ name: release.id, pipeline: 'Staging' })).rejects.toThrow('collide');
    expect((await provider.getRelease!(release.id)).name).toBe('12');
  });

  it('rolls every linked issue, not just the default list page', async () => {
    const provider = createLocalProvider({ cwd });
    const release = await provider.createRelease!({ name: 'Bulk', pipeline: 'Production' });
    const store = JSON.parse(await readFile(join(cwd, '.dirgha/work/releases.json'), 'utf8')) as { releases: Array<{ id: string; name: string }> };
    store.releases.push({ ...release, id: 'release-3', name: 'Archived' });
    await writeFile(join(cwd, '.dirgha/work/releases.json'), JSON.stringify(store), 'utf8');
    const items: WorkItem[] = Array.from({ length: 120 }, (_, index) => ({
      source: 'local', id: `local:local-${index + 1}`, externalId: `local-${index + 1}`,
      title: `Issue ${index + 1}`, description: '', status: index === 0 ? 'done' : 'planned',
      labels: [], acceptance: [], releases: [release],
    }));
    await writeFile(join(cwd, '.dirgha/work/items.json'), JSON.stringify({ version: 1, items }), 'utf8');
    const result = await provider.transitionRelease!(release.id, 'completed');
    expect(result.rollover?.id).toBe('release-4');
    expect(result.movedIssues).toHaveLength(119);
    expect(await provider.list({ release: result.rollover!.id })).toHaveLength(119);
    expect((await provider.list({ release: release.id })).map((entry) => entry.id)).toEqual(['local:local-1']);
  });
});
