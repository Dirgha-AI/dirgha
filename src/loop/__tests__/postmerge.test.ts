import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalTicketSource } from '../board.js';
import type { CommandResult } from '../../git/runner.js';
import type { GhRunner } from '../merge.js';
import { DEFAULT_LABELS } from '../types.js';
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

function fakeGh(conclusion = 'failure', logResult?: Pick<CommandResult, 'exitCode' | 'stdout' | 'stderr'>): GhRunner {
  return async (args) => {
    if (args[0] === 'run' && args[1] === 'list') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            databaseId: 123,
            headSha: SHA,
            conclusion,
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
      return logResult ?? {
        exitCode: conclusion === 'cancelled' ? 1 : 0,
        stderr: conclusion === 'cancelled' ? 'No failed jobs were found; cancelled jobs have no failed log' : '',
        stdout: conclusion === 'cancelled' ? '' : 'FAIL src/loop/__tests__/scope.test.ts\nAssertionError: expected true to be false\n',
      };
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

  it('collects cancelled runs as incomplete rather than silently skipping them', async () => {
    const regressions = await collectRegressions(fakeGh('cancelled'), dir);
    expect(regressions).toHaveLength(1);
    expect(regressions[0]!.run.conclusion).toBe('cancelled');
    expect(regressions[0]!.logTail).toContain('No failed jobs were found');
    expect(regressionTicketTitle(regressions[0]!.run)).toBe(
      'P0 post-merge verification incomplete: ci-heavy.yml on abcdef12',
    );
    expect(regressionTicketDescription(regressions[0]!)).toContain('did not complete for `main`');
    expect(regressionTicketDescription(regressions[0]!)).toContain('later green runs do not establish its result');
    expect(regressionTicketDescription(regressions[0]!)).toContain(`Complete exact-SHA post-merge CI for ${SHA}`);
    expect(regressionTicketDescription(regressions[0]!)).not.toContain('Revert commit:');

    const result = await fileRegressionTickets({
      source: createLocalTicketSource({ cwd: dir }),
      regressions,
    });
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.labels).toEqual([
      'p0', 'post-merge-verification-incomplete', 'exact-sha-rerun', 'needs-human',
    ]);
    expect(result.created[0]!.priority).toBe(1);
  });

  it('does not throw when a published run has no conclusion', async () => {
    const regression = (await collectRegressions(fakeGh(), dir))[0]!;
    regression.run.conclusion = null;
    expect(regressionTicketTitle(regression.run)).toContain('post-merge regression');
    expect(regressionTicketDescription(regression)).toContain(`Revert commit: ${SHA}`);
  });

  it('declares cancellation labels in code and repository setup', async () => {
    const setup = await readFile(join(process.cwd(), 'scripts/setup-auto-merge.sh'), 'utf8');
    for (const label of [DEFAULT_LABELS.postMergeVerificationIncomplete, DEFAULT_LABELS.exactShaRerun]) {
      expect(setup).toContain(`ensure_label "${label}"`);
    }
  });

  it.each(['cancelled', 'failure'])('surfaces log-query errors for %s runs', async (conclusion) => {
    await expect(collectRegressions(fakeGh(conclusion, {
      exitCode: 1,
      stdout: '',
      stderr: 'gh: HTTP 403: Resource not accessible by integration',
    }), dir)).rejects.toThrow(/gh run view 123 --log-failed failed \(exit 1\).*HTTP 403/);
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
