import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boardItemToTicket,
  createBoardTicketSource,
  createLocalTicketSource,
  readBoardJsonl,
  updateBoardItem,
  writeBoardJsonl,
} from '../board.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-loop-board-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('loop board.jsonl source', () => {
  it('reads, updates and creates board items in place', async () => {
    const boardPath = join(dir, 'board.jsonl');
    await writeBoardJsonl(boardPath, [
      { id: 'F-001', title: 'P1 thing', status: 'backlog', priority: 'P1', next_step: 'do it', scope: ['src/work/**'] },
      { id: 'F-002', title: 'Done thing', status: 'done', priority: 'P0' },
      { id: 'F-003', title: 'P0 thing', status: 'triaged', priority: 'P0' },
    ]);
    const items = await readBoardJsonl(boardPath);
    expect(items).toHaveLength(3);
    const ticket = boardItemToTicket(items[0]!);
    expect(ticket.priority).toBe(2);
    expect(ticket.description).toContain('## Scope');
    expect(ticket.description).toContain('src/work/**');

    const source = createBoardTicketSource({ path: boardPath });
    const ready = await source.listReady();
    expect(ready.map((entry) => entry.id)).toEqual(['F-003', 'F-001']);

    const updated = await updateBoardItem(boardPath, 'F-001', { status: 'building' }, () => new Date('2026-12-28T10:00:00Z'));
    expect(updated?.status).toBe('building');
    expect(updated?.updated).toBe('2026-12-28T10:00:00.000Z');
    expect((await source.listReady()).map((entry) => entry.id)).toEqual(['F-003']);
    const created = await source.create({
      title: 'P0 regression',
      description: 'failed\n\n## Scope\n- **',
      labels: ['p0', 'post-merge-regression'],
      priority: 1,
    });
    expect(created.id).toBe('F-004');
    const after = await readBoardJsonl(boardPath);
    expect(after.find((item) => item.id === 'F-004')?.priority).toBe('P0');
    expect(after.find((item) => item.id === 'F-004')?.labels).toContain('p0');
  });

  it('tolerates malformed lines', async () => {
    const boardPath = join(dir, 'board.jsonl');
    await writeFile(boardPath, '{"id":"F-001","title":"ok"}\nnot json\n\n{"id":"F-002","title":"also ok"}\n', 'utf8');
    expect((await readBoardJsonl(boardPath)).map((item) => item.id)).toEqual(['F-001', 'F-002']);
  });
});

describe('loop local tracker source', () => {
  it('lists ready tickets in priority order and updates status', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const low = await source.create({
      title: 'Low priority',
      description: '## Scope\n- docs/**',
      labels: ['auto-merge', 'risk:low'],
      priority: 4,
    });
    const urgent = await source.create({
      title: 'Urgent fix',
      description: '## Scope\n- src/work/**',
      labels: ['auto-merge', 'risk:low'],
      priority: 1,
    });
    const ready = await source.listReady();
    expect(ready.map((ticket) => ticket.id)).toEqual([urgent.id, low.id]);
    await source.claim(urgent.id, 'claimed by test');
    await source.markInReview(urgent.id, 'https://github.com/Dirgha-AI/dirgha/pull/1');
    const open = await source.listOpen();
    expect(open.find((ticket) => ticket.id === urgent.id)?.status).toBe('in_review');
    await source.markDone(urgent.id, 'merged');
    const items = JSON.parse(await readFile(join(dir, '.dirgha', 'work', 'items.json'), 'utf8')) as {
      items: Array<{ id: string; status: string }>;
    };
    expect(items.items.find((item) => item.id === urgent.id)?.status).toBe('done');
  });
});
