/**
 * Native project milestones, updates, documents and linked issue behavior.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalProvider, type WorkProject } from '../index.js';

function clock() {
  let current = Date.parse('2026-12-27T10:00:00.000Z');
  return {
    now: () => new Date(current),
    advance() {
      current += 1000;
    },
  };
}

describe('local work projects', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-projects-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('manages milestones, health updates, Markdown documents and issue membership', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now, actor: 'tester' });
    const project = await provider.createProject!({
      name: 'Parser',
      status: 'started',
      targetDate: '2027-01-15',
      health: 'on_track',
    });
    expect(project).toMatchObject({ id: 'project-1', status: 'started', health: 'on_track' });
    expect(project.milestones).toBeUndefined();

    const item = await provider.create({ title: 'Implement parser' });
    const linked = await provider.update(item.id, { project: project.id });
    expect(linked.project).toBe('Parser');
    expect((await provider.list({ project: project.id })).map((entry) => entry.id)).toEqual([item.id]);

    const milestone = await provider.createProjectMilestone!('Parser', {
      name: 'Recursive descent',
      description: 'Replace the tokenizer boundary',
      targetDate: '2027-01-08',
    });
    expect(milestone).toMatchObject({ id: 'milestone-1', status: 'planned', targetDate: '2027-01-08' });
    time.advance();
    const completed = await provider.updateProjectMilestone!('Parser', milestone.id, { status: 'completed' });
    expect(completed.completedAt).toBe('2026-12-27T10:00:01.000Z');
    time.advance();
    const reopened = await provider.updateProjectMilestone!('Parser', milestone.name, {
      status: 'in_progress',
      targetDate: null,
      name: 'Parser core',
    });
    expect(reopened).toMatchObject({ name: 'Parser core', status: 'in_progress' });
    expect(reopened.targetDate).toBeUndefined();
    expect(reopened.completedAt).toBeUndefined();
    expect(await provider.listProjectMilestones!('project-1')).toEqual([reopened]);

    time.advance();
    const risk = await provider.createProjectUpdate!('project-1', {
      body: 'The corpus exposed a parser regression.',
      health: 'at_risk',
    });
    time.advance();
    const recovery = await provider.createProjectUpdate!('project-1', {
      body: 'The regression is fixed and the corpus passes.',
      health: 'on_track',
    });
    expect(risk.health).toBe('at_risk');
    expect(recovery).toMatchObject({ id: 'project-update-2', author: 'tester', health: 'on_track' });
    expect((await provider.getProject!('Parser')).health).toBe('on_track');
    expect((await provider.listProjectUpdates!('Parser')).map((entry) => entry.health)).toEqual([
      'at_risk',
      'on_track',
    ]);

    time.advance();
    const document = await provider.createProjectDocument!('Parser', {
      title: 'Parser design',
      content: '# Design\n\nKeep the parser deterministic.\n',
    });
    time.advance();
    const edited = await provider.updateProjectDocument!('Parser', document.id, {
      title: 'Parser architecture',
      content: '# Architecture\n\nParse tests offline.\n',
    });
    expect(edited).toMatchObject({ id: 'document-1', title: 'Parser architecture', author: 'tester' });
    expect(await provider.getProjectDocument!('Parser', 'Parser architecture')).toEqual(edited);
    expect(await provider.listProjectDocuments!('Parser')).toEqual([edited]);

    time.advance();
    const cleared = await provider.updateProject!('Parser', { targetDate: null });
    expect(cleared.targetDate).toBeUndefined();
    expect(cleared.health).toBe('on_track');
    await provider.updateProject!('Parser', { targetDate: '2027-03-01' });
    const clearedWhitespace = await provider.updateProject!('Parser', { targetDate: ' ', health: null });
    expect(clearedWhitespace.targetDate).toBeUndefined();
    expect(clearedWhitespace.health).toBeUndefined();
    expect((await provider.listProjectUpdates!('Parser')).map((entry) => entry.health)).toEqual([
      'at_risk',
      'on_track',
    ]);

    const activity = await provider.listActivity!({ item: project.id });
    expect(activity.map((entry) => entry.type)).toEqual(
      expect.arrayContaining([
        'document_updated',
        'project_updated',
        'project_update_posted',
        'milestone_updated',
        'milestone_created',
        'project_created',
      ]),
    );
    const stored = JSON.parse(await readFile(join(directory, '.dirgha/work/projects.json'), 'utf8')) as {
      version: number;
      projects: WorkProject[];
    };
    expect(stored.version).toBe(1);
    expect(stored.projects[0]?.documents?.[0]?.content).toBe('# Architecture\n\nParse tests offline.\n');
  });

  it('validates project-bound operations and isolates their records', async () => {
    const provider = createLocalProvider({ cwd: directory });
    await provider.createProject!({ name: 'One' });
    await provider.createProject!({ name: 'Two' });
    expect((await provider.createProject!({ name: 'No target', targetDate: ' ' })).targetDate).toBeUndefined();
    const first = await provider.createProjectMilestone!('One', { name: 'First', status: 'completed' });
    const second = await provider.createProjectMilestone!('Two', { name: 'Second' });
    expect(second.id).toBe('milestone-2');
    expect(first.completedAt).toBeTruthy();
    expect(await provider.listProjectMilestones!('Two')).toEqual([second]);

    await expect(provider.updateProjectMilestone!('One', 'Second', { status: 'planned' })).rejects.toThrow(
      "Milestone 'Second' not found in project 'One'",
    );
    await expect(provider.getProjectDocument!('One', 'missing')).rejects.toThrow("Document 'missing' not found");
    await expect(provider.createProjectMilestone!('One', { name: ' ' })).rejects.toThrow('Milestone name is required');
    await expect(provider.createProjectUpdate!('One', { body: '\n' })).rejects.toThrow('Project update body is required');
    await expect(provider.createProjectDocument!('One', { title: ' ' })).rejects.toThrow('Document title is required');
    await provider.createProjectDocument!('One', { title: 'Existing' });
    const beforeEmptyEdit = await readFile(join(directory, '.dirgha/work/projects.json'), 'utf8');
    await expect(provider.updateProjectDocument!('One', 'Existing', {})).rejects.toThrow(
      'Document update requires a title or content',
    );
    expect(await readFile(join(directory, '.dirgha/work/projects.json'), 'utf8')).toBe(beforeEmptyEdit);
    await expect(
      provider.createProjectUpdate!('One', { body: 'Bad health', health: 'done' as never }),
    ).rejects.toThrow("Unknown project health 'done'");
    await expect(
      provider.createProjectMilestone!('One', { name: 'Bad status', status: 'done' as never }),
    ).rejects.toThrow("Unknown milestone status 'done'");
    await expect(provider.createProjectMilestone!('One', { name: 'Bad date', targetDate: 'soon' })).rejects.toThrow(
      '--target must be an ISO date',
    );
    await expect(
      provider.createProjectMilestone!('One', { name: 'Bad calendar date', targetDate: '2027-02-30' }),
    ).rejects.toThrow('Project target date must be an ISO calendar date');
    await expect(provider.createProject!({ name: 'Invalid target', targetDate: 'Tuesday' })).rejects.toThrow(
      '--target must be an ISO date',
    );
    await expect(provider.updateProjectDocument!('One', 'missing', { title: 'x' })).rejects.toThrow(
      "Document 'missing' not found in project 'One'",
    );
    await expect(provider.listProjectUpdates!('missing')).rejects.toThrow("Project 'missing' not found");
  });

  it('reads existing version-1 projects without required migrations', async () => {
    const workDirectory = join(directory, '.dirgha/work');
    await mkdir(workDirectory, { recursive: true });
    await writeFile(
      join(workDirectory, 'projects.json'),
      `${JSON.stringify({
        version: 1,
        projects: [{ id: 'project-4', name: 'Legacy', status: 'planned', createdAt: '2026-01-01T00:00:00Z' }],
      })}\n`,
      'utf8',
    );
    const provider = createLocalProvider({ cwd: directory });
    expect(await provider.listProjectMilestones!('Legacy')).toEqual([]);
    expect(await provider.listProjectUpdates!('Legacy')).toEqual([]);
    expect(await provider.listProjectDocuments!('Legacy')).toEqual([]);
    const created = await provider.createProjectDocument!('Legacy', { title: 'Notes' });
    expect(created.id).toBe('document-1');
    const next = await provider.createProject!({ name: 'Next' });
    expect(next.id).toBe('project-5');
  });
});
