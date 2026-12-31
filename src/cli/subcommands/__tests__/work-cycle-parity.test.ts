import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalProvider } from '../../../work/local-provider.js';
import { createWorkSubcommand } from '../work.js';

async function run(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    return { code: await createWorkSubcommand().run(args, { cwd }), stdout: out.join(''), stderr: err.join('') };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

async function runJson(args: string[], cwd: string): Promise<{ code: number; json: any; stderr: string }> {
  const result = await run([...args, '--json'], cwd);
  if (!result.stdout.trim()) throw new Error(`No JSON output (exit ${result.code}): ${result.stderr}`);
  return { code: result.code, json: JSON.parse(result.stdout), stderr: result.stderr };
}

describe('dirgha work cycle parity — progress and rollover', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dirgha-cycle-parity-'));
    const provider = createLocalProvider({ cwd });
    await provider.createCycle!({ name: 'Sprint 1' });
    await provider.createCycle!({ name: 'Sprint 2' });
    await provider.create({ title: 'Done', cycle: 'cycle-1', estimate: 2, status: 'done' });
    await provider.create({ title: 'Open', cycle: 'cycle-1', estimate: 3 });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  it('prints progress and returns a complete JSON report', async () => {
    const human = await run(['cycle', 'report', 'Sprint 1'], cwd);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('Progress: 1/2 items (50%)');
    expect(human.stdout).toContain('Scope: 2/5 points (40%)');
    expect(human.stdout).toContain('Unfinished: 1');
    expect(human.stdout).toContain('Open');

    const json = await runJson(['cycle', 'report', 'cycle-1'], cwd);
    expect(json.code).toBe(0);
    expect(json.json.progress).toEqual({ total: 2, completed: 1, scope: 5, completedScope: 2, percent: 50, scopePercent: 40 });
    expect(json.json.scopeChanges).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'added', title: 'Open' })]));
  });

  it('rollover is dry-run by default and only --apply mutates', async () => {
    const path = (file: string) => join(cwd, '.dirgha', 'work', file);
    const originalCycles = await readFile(path('cycles.json'), 'utf8');
    const originalItems = await readFile(path('items.json'), 'utf8');
    const plan = await runJson(['cycle', 'rollover', 'cycle-1', '--into', 'Sprint 2'], cwd);
    expect(plan.code).toBe(0);
    expect(plan.json).toMatchObject({ applied: false, closesSource: true });
    expect(plan.json.carriedOver).toHaveLength(1);
    expect(await readFile(path('cycles.json'), 'utf8')).toBe(originalCycles);
    expect(await readFile(path('items.json'), 'utf8')).toBe(originalItems);

    const human = await run(['cycle', 'rollover', 'cycle-1', '--into', 'cycle-2', '--apply'], cwd);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('Rolled over 1 unfinished item(s)');
    expect(human.stdout).toContain('Applied.');
    expect((await runJson(['cycle', 'report', 'cycle-2'], cwd)).json.items[0]).toMatchObject({ title: 'Open', cycle: 'cycle-2' });
    expect((await runJson(['cycle', 'report', 'cycle-1'], cwd)).json.items).toHaveLength(1);
  });

  it('rejects conflicting flags and ignores no target customization with --into', async () => {
    const conflicting = await run(['cycle', 'rollover', 'cycle-1', '--apply', '--dry-run'], cwd);
    expect(conflicting.code).toBe(1);
    expect(conflicting.stderr).toContain('Choose either --apply or --dry-run');
    const customized = await run(['cycle', 'rollover', 'cycle-1', '--into', 'cycle-2', '--name', 'Ignored'], cwd);
    expect(customized.code).toBe(1);
    expect(customized.stderr).toContain('--into cannot be combined');
    expect((await runJson(['cycle', 'report', 'cycle-1'], cwd)).json.cycle.status).toBe('active');
  });

  it('selects Linear reads through the CLI and refuses remote cycle mutations', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'offline-test-key');
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      const data = body.query.includes('cycles(')
        ? { cycles: { nodes: [{ id: 'remote-1', number: 42, name: 'Remote sprint', isActive: true, createdAt: '2026-12-01' }], pageInfo: { hasNextPage: false } } }
        : { cycle: {
            id: 'remote-1', number: 42, name: 'Remote sprint', isActive: true, createdAt: '2026-12-01',
            issueCountHistory: [1], completedIssueCountHistory: [0], scopeHistory: [3], completedScopeHistory: [0],
            issues: { nodes: [], pageInfo: { hasNextPage: false } },
          } };
      return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const result = await runJson(['cycle', 'report', 'Remote sprint', '--provider', 'linear'], cwd);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ cycle: { id: 'remote-1', status: 'active' }, progress: { total: 1, scope: 3 }, history: { scope: [3], completedScope: [0], issueCount: [1], completedIssueCount: [0] } });
    expect(fetch).toHaveBeenCalled();

    const cyclesBefore = await readFile(join(cwd, '.dirgha', 'work', 'cycles.json'), 'utf8');
    const mutation = await run(['cycle', 'rollover', 'cycle-1', '--provider', 'linear', '--apply'], cwd);
    expect(mutation.code).toBe(1);
    expect(mutation.stderr).toContain('only supported by the local provider');
    expect(await readFile(join(cwd, '.dirgha', 'work', 'cycles.json'), 'utf8')).toBe(cyclesBefore);
  });
});
