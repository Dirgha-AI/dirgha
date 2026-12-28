import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalTicketSource } from '../board.js';
import type { GhRunner } from '../merge.js';
import {
  collectRegressions,
  fileRegressionTickets,
  regressionTicketDescription,
  regressionTicketTitle,
} from '../postmerge.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-loop-postmerge-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';

function fakeGh(): GhRunner {
  return async (args) => {
    if (args[0] === 'run' && args[1] === 'list') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            databaseId: 123,
            headSha: SHA,
            conclusion: 'failure',
            createdAt: '2026-12-28T09:00:00Z',
            updatedAt: '2026-12-28T09:20:00Z',
            workflowName: 'ci-heavy.yml',
            url: 'https://github.com/Dirgha-AI/dirgha/actions/runs/123',
          },
          {
            databaseId: 122,
            headSha: 'f'.repeat(40),
            conclusion: 'success',
            createdAt: '2026-12-28T08:00:00Z',
            updatedAt: '2026-12-28T08:20:00Z',
            workflowName: 'ci-heavy.yml',
          },
        ]),
      };
    }
    if (args[0] === 'run' && args[1] === 'view') {
      return { exitCode: 0, stderr: '', stdout: 'FAIL src/loop/__tests__/scope.test.ts\nAssertionError: expected true to be false\n' };
    }
    return { exitCode: 1, stderr: `unexpected gh ${args.join(' ')}`, stdout: '' };
  };
}

describe('loop post-merge regression intake', () => {
  it('collects failed heavy runs with a log tail', async () => {
    const regressions = await collectRegressions(fakeGh(), dir, { workflow: 'ci-heavy.yml', limit: 5 });
    expect(regressions).toHaveLength(1);
    expect(regressions[0]!.run.headSha).toBe(SHA);
    expect(regressions[0]!.logTail).toContain('AssertionError');
    expect(regressionTicketTitle(regressions[0]!.run)).toContain('abcdef12');
    expect(regressionTicketDescription(regressions[0]!)).toContain(`Revert commit: ${SHA}`);
  });

  it('files a P0 ticket once and dedupes by commit SHA', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const regressions = await collectRegressions(fakeGh(), dir);
    const first = await fileRegressionTickets({ source, regressions });
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.labels).toEqual(expect.arrayContaining(['p0', 'post-merge-regression', 'revert', 'auto-merge']));
    expect(first.created[0]!.priority).toBe(1);
    const second = await fileRegressionTickets({ source, regressions });
    expect(second.created).toHaveLength(0);
    expect(second.skipped[0]!.reason).toContain('already mentions');
  });
});
