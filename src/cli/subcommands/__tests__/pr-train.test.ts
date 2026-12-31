// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prSubcommand } from '../pr.js';
import { trainPr } from '../../../pr/__tests__/train-fixture.js';

import { execCommandRunner } from '../../../git/runner.js';

vi.mock('../../../git/runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../git/runner.js')>()
  return {
    ...actual,
    execCommandRunner: vi.fn(() => { throw new Error('pr train must not spawn Git or GitHub commands'); }),
  };
});

async function cwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dirgha-pr-train-'));
}

function capture() {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return { stdout, stderr, json: () => JSON.parse(vi.mocked(process.stdout.write).mock.calls.map(([chunk]) => String(chunk)).join('')) };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('dirgha pr train (B6/G5)', () => {
  it('reports gate allow for clean fixtures', async () => {
    const dir = await cwd();
    await writeFile(join(dir, 'queue.json'), JSON.stringify({ prs: [trainPr(1), trainPr(2, { stackedOn: 1 })] }));
    const io = capture();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--json'], { cwd: dir })).toBe(0);
    const plan = io.json();
    expect(plan.schema).toBe('dirgha.pr-merge-train.v1');
    expect(plan.mode).toBe('plan');
    expect(plan.ordered).toEqual([1, 2]);
    expect(plan.blocked).toEqual([]);
    expect(plan.plan.every((entry: any) => entry.gate.verdict === 'allow' && !entry.executed)).toBe(true);
  });

  it('rejects a conflicting fixture with an explicit gate verdict', async () => {
    const dir = await cwd();
    await writeFile(join(dir, 'queue.json'), JSON.stringify({ prs: [trainPr(1, { gate: { mergeable: 'CONFLICTING' } })] }));
    const io = capture();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--json'], { cwd: dir })).toBe(1);
    expect(io.json().blocked).toEqual([1]);
    expect(io.json().plan[0].gate.verdict).toBe('refuse');
  });

  it('keeps children behind parents and propagates a parent block', async () => {
    const dir = await cwd();
    await writeFile(join(dir, 'queue.json'), JSON.stringify({ prs: [trainPr(2, { stackedOn: 1 }), trainPr(1, { gate: { isDraft: true } })] }));
    const io = capture();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--json'], { cwd: dir })).toBe(1);
    expect(io.json().blocked).toEqual([1, 2]);
    expect(io.json().plan.find((e: any) => e.number === 2).reason).toContain('parent PR #1 is blocked');
  });

  it('applies --max-prs and human-readable output without executing', async () => {
    const dir = await cwd();
    await writeFile(join(dir, 'queue.json'), JSON.stringify({ prs: [trainPr(1), trainPr(2)] }));
    const io = capture();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--max-prs', '1'], { cwd: dir })).toBe(0);
    const text = io.stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(text).toContain('1 ready');
    expect(text).toContain('nothing merged');
    expect(text).toContain('over limit');
  });

  it('rejects --apply without writing a plan or spawning forge commands', async () => {
    const io = capture();
    for (const apply of ['--apply', '--apply=true']) {
      expect(await prSubcommand.run(
        ['train', '--plan', 'never-opened.json', apply, '--json'],
        { cwd: process.cwd() },
      )).toBe(1);
    }
    expect(io.stdout).not.toHaveBeenCalled();
    expect(io.stderr).toHaveBeenCalledTimes(2);
    expect(io.stderr).toHaveBeenCalledWith('dirgha pr train is plan-only and does not execute merges.\n');
    expect(vi.mocked(execCommandRunner)).not.toHaveBeenCalled();
  });

  it('rejects a malformed queue or limit and never silently succeeds', async () => {
    const dir = await cwd();
    await writeFile(join(dir, 'queue.json'), JSON.stringify({ prs: [{ number: 1 }] }));
    const io = capture();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--json'], { cwd: dir })).toBe(1);
    expect(io.stderr).toHaveBeenCalled();
    io.stderr.mockClear();
    expect(await prSubcommand.run(['train', '--plan', 'queue.json', '--max-prs', '0', '--json'], { cwd: dir })).toBe(1);
    expect(io.stderr).toHaveBeenCalled();
  });
});
