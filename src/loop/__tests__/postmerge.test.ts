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

function fakeGh(
  conclusion = 'failure',
  logResult?: Pick<CommandResult, 'exitCode' | 'stdout' | 'stderr'>,
  jobs: Array<Record<string, string>> = [{ name: 'unit', conclusion: 'failure', status: 'completed' }],
  jobResult?: Pick<CommandResult, 'exitCode' | 'stdout' | 'stderr'>,
): GhRunner {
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
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--json')) {
      return jobResult ?? {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ jobs }),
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
    expect(regressionTicketTitle(regressions[0]!.run)).toContain('post-merge regression');
    expect(regressions[0]!.run.verificationReason).toBeUndefined();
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

  it('classifies an aggregate failure with only cancelled jobs as incomplete', async () => {
    const [regression] = await collectRegressions(fakeGh('failure', {
      exitCode: 1,
      stdout: '',
      stderr: 'No failed jobs were found',
    }, [
      { name: 'linux', conclusion: 'success', status: 'completed' },
      { name: 'macos', conclusion: 'cancelled', status: 'completed' },
    ]), dir);
    expect(regression?.run.conclusion).toBe('failure');
    expect(regression?.run.verificationReason).toContain('1 cancelled');
    expect(regressionTicketTitle(regression!.run)).toContain('verification incomplete');
    expect(regressionTicketDescription(regression!)).toContain('Job evidence:');
    expect(regressionTicketDescription(regression!)).not.toContain('Revert commit:');
    const filed = await fileRegressionTickets({
      source: createLocalTicketSource({ cwd: dir }), regressions: [regression!],
    });
    expect(filed.created[0]?.labels).toEqual([
      'p0', 'post-merge-verification-incomplete', 'exact-sha-rerun', 'needs-human',
    ]);
  });

  it.each(['failure', 'startup_failure', 'timed_out'])('requires verification when %s has no jobs', async (conclusion) => {
    const [regression] = await collectRegressions(fakeGh(conclusion, undefined, []), dir);
    expect(regression?.run.conclusion).toBe(conclusion);
    if (conclusion === 'failure') {
      expect(regression?.run.verificationReason).toContain('without any reported jobs');
      expect(regressionTicketDescription(regression!)).toContain('no failed job establishes a regression');
    } else {
      expect(regressionTicketDescription(regression!)).toContain('did not complete for `main`');
    }
    expect(regressionTicketTitle(regression!.run)).toContain('verification incomplete');
    expect(regressionTicketDescription(regression!)).not.toContain('Revert commit:');
  });

  it('retains regression semantics for real failures mixed with cancellations', async () => {
    const [regression] = await collectRegressions(fakeGh('failure', undefined, [
      { name: 'linux', conclusion: 'success', status: 'completed' },
      { name: 'macos', conclusion: 'cancelled', status: 'completed' },
      { name: 'windows', conclusion: 'failure', status: 'completed' },
    ]), dir);
    expect(regression?.run.verificationReason).toBeUndefined();
    expect(regressionTicketTitle(regression!.run)).toContain('post-merge regression');
    expect(regressionTicketDescription(regression!)).toContain(`Revert commit: ${SHA}`);
  });

  it('requires incomplete verification when job metadata is unavailable', async () => {
    const [regression] = await collectRegressions(fakeGh('failure', {
      exitCode: 1, stdout: '', stderr: 'gh: HTTP 403: log access denied',
    }, undefined, {
      exitCode: 1, stdout: '', stderr: 'gh: HTTP 403: job access denied',
    }), dir);
    expect(regression?.logError).toContain('log access denied');
    expect(regression?.jobError).toContain('job access denied');
    expect(regression?.run.verificationReason).toContain('verification is incomplete');
    const description = regressionTicketDescription(regression!);
    expect(description).toContain('CI evidence warnings');
    expect(description).toContain('log access denied');
    expect(description).toContain('job access denied');
    expect(description).not.toContain(`Revert commit: ${SHA}`);
    expect(regressionTicketTitle(regression!.run)).toContain('post-merge verification incomplete');
  });

  it.each(['{"jobs":"unavailable"}', '{"jobs":[{"conclusion":42}]}', '{'])(
    'requires incomplete verification on invalid job metadata: %s',
    async (stdout) => {
      const [regression] = await collectRegressions(fakeGh('failure', undefined, undefined, {
        exitCode: 0, stdout, stderr: '',
      }), dir);
      expect(regression?.jobError).toContain('invalid job metadata');
      expect(regression?.run.verificationReason).toContain('verification is incomplete');
      expect(regressionTicketTitle(regression!.run)).toContain('post-merge verification incomplete');
      expect(regressionTicketDescription(regression!)).not.toContain(`Revert commit: ${SHA}`);
    },
  );

  it('captures a thrown job query without aborting intake', async () => {
    const normal = fakeGh();
    const gh: GhRunner = async (args, options) => {
      if (args[0] === 'run' && args[1] === 'view' && args.includes('--json')) {
        throw new Error('job metadata unavailable');
      }
      return normal(args, options);
    };
    const [regression] = await collectRegressions(gh, dir);
    expect(regression?.jobError).toContain('job metadata unavailable');
    expect(regression?.run.verificationReason).toContain('verification is incomplete');
    expect(regression?.logTail).toContain('AssertionError');
    expect(regressionTicketTitle(regression!.run)).toContain('post-merge verification incomplete');
    expect(regressionTicketDescription(regression!)).not.toContain(`Revert commit: ${SHA}`);
  });

  it('does not throw when a published run has no conclusion', async () => {
    const regression = (await collectRegressions(fakeGh(), dir))[0]!;
    regression.run.conclusion = null;
    expect(regressionTicketTitle(regression.run)).toContain('post-merge verification incomplete');
    expect(regressionTicketDescription(regression)).toContain('Complete exact-SHA post-merge CI');
    expect(regressionTicketDescription(regression)).toContain('Conclusion: not reported');
  });

  it('declares cancellation labels in code and repository setup', async () => {
    const setup = await readFile(join(process.cwd(), 'scripts/setup-auto-merge.sh'), 'utf8');
    for (const label of [DEFAULT_LABELS.postMergeVerificationIncomplete, DEFAULT_LABELS.exactShaRerun]) {
      expect(setup).toContain(`ensure_label "${label}"`);
    }
  });

  it.each(['cancelled', 'failure'])('preserves log-query diagnostics for %s runs', async (conclusion) => {
    const [regression] = await collectRegressions(fakeGh(conclusion, {
      exitCode: 1,
      stdout: '',
      stderr: 'gh: HTTP 403: Resource not accessible by integration',
    }), dir);
    expect(regression?.logError).toContain('HTTP 403');
    expect(regressionTicketDescription(regression!)).toContain('CI evidence warnings');
    expect(regressionTicketDescription(regression!)).toContain('HTTP 403');
  });

  it.each(['cancelled', 'timed_out', 'startup_failure'])('retains no failed logs for incomplete %s runs without a thrown error', async (conclusion) => {
    const [regression] = await collectRegressions(fakeGh(conclusion, {
      exitCode: 0,
      stdout: '',
      stderr: 'gh: no failed jobs were found',
    }), dir);
    expect(regression?.logError).toBeUndefined();
    expect(regression?.logTail).toContain('no failed jobs');
    expect(regressionTicketTitle(regression!.run)).toContain('verification incomplete');
    expect(regressionTicketDescription(regression!)).toContain('Complete exact-SHA post-merge CI');
  });

  it('does not mistake a failing log query containing no-failed-jobs text for success', async () => {
    const [regression] = await collectRegressions(fakeGh('cancelled', {
      exitCode: 1,
      stdout: '',
      stderr: 'gh: invalid log path: no failed jobs were found',
    }), dir);
    expect(regression?.logError).toContain('invalid log path');
    expect(regressionTicketDescription(regression!)).toContain('CI evidence warnings');
  });

  it('retains stderr when a failed log query also returns stdout', async () => {
    const [regression] = await collectRegressions(fakeGh('failure', {
      exitCode: 1,
      stdout: 'partial log output',
      stderr: 'gh: HTTP 403: log access denied',
    }), dir);
    expect(regression?.logTail).toBe('partial log output');
    expect(regression?.logError).toContain('log access denied');
    expect(regression?.logError).toContain('partial log output');
    const description = regressionTicketDescription(regression!);
    expect(description).toContain('A failed job establishes a regression');
    expect(description).not.toContain('Without failed-job evidence');
    expect(description).toContain(`Revert commit: ${SHA}`);
  });

  it('retains other failed runs after a per-run log-query error', async () => {
    const rows = [123, 124].map((databaseId) => ({
      databaseId, headSha: databaseId === 123 ? SHA : 'e'.repeat(40),
      conclusion: 'failure', createdAt: '2026-12-28T09:00:00Z',
      updatedAt: '2026-12-28T09:20:00Z', workflowName: 'ci-heavy.yml',
    }));
    const gh: GhRunner = async (args) => {
      if (args[0] === 'run' && args[1] === 'list') {
        return { exitCode: 0, stderr: '', stdout: JSON.stringify(rows) };
      }
      if (args[1] === 'view' && args.includes('--json')) {
        if (args[2] === '123') {
          return { exitCode: 1, stdout: '', stderr: 'gh: HTTP 403: temporary job-query denial' };
        }
        return { exitCode: 0, stdout: JSON.stringify({ jobs: [{ conclusion: 'failure' }] }), stderr: '' };
      }
      if (args[1] === 'view' && args[2] === '123') {
        throw new Error('temporary log-query denial');
      }
      return { exitCode: 0, stdout: '', stderr: 'gh: no failed jobs found' };
    };
    const regressions = await collectRegressions(gh, dir);
    expect(regressions).toHaveLength(2);
    expect(regressions[0]?.logError).toContain('temporary log-query denial');
    expect(regressions[1]?.logError).toBeUndefined();
    expect(regressionTicketTitle(regressions[1]!.run)).toContain('post-merge regression');
    expect(regressions[0]?.jobError).toContain('temporary job-query denial');
    expect(regressions[0]?.run.verificationReason).toContain('verification is incomplete');
    expect(regressions.slice(1).map((regression) => regression.jobError))
      .toEqual([undefined]);
    expect(regressions[1]?.logTail).toContain('no failed jobs');
  });

  it('keeps failure tickets separate from legacy verification titles without labels', async () => {
    const sha = 'f'.repeat(40);
    const existing = createLocalTicketSource({ cwd: dir });
    await existing.create({
      title: `P0 post-merge verification incomplete: ci-heavy timed out @ ${sha}`,
      description: 'Legacy ticket predates verification-class labels',
      labels: [DEFAULT_LABELS.p0, DEFAULT_LABELS.needsHuman], priority: 1,
    });
    const regression = (await collectRegressions(fakeGh(), dir))[0]!;
    regression.run.headSha = sha;
    const result = await fileRegressionTickets({ source: existing, regressions: [regression] });
    expect(result.created).toHaveLength(1);
    expect(regressionTicketDescription(regression)).toContain(`Revert commit: ${sha}`);
  });

  it('uses labels instead of captured log text when deduplicating', async () => {
    const existing = createLocalTicketSource({ cwd: dir });
    await existing.create({
      title: `P0 post-merge regression: ci-heavy failed on ${SHA}`,
      description: 'Captured log: P0 post-merge verification incomplete: an unrelated test message',
      labels: [DEFAULT_LABELS.postMergeRegression], priority: 1,
    });
    const result = await fileRegressionTickets({
      source: existing, regressions: await collectRegressions(fakeGh('cancelled'), dir),
    });
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.labels).toContain(DEFAULT_LABELS.postMergeVerificationIncomplete);
  });

  it('allows a real failure after an incomplete ticket at the same SHA', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const incomplete = await fileRegressionTickets({
      source, regressions: await collectRegressions(fakeGh('cancelled'), dir),
    });
    expect(incomplete.created).toHaveLength(1);
    const failure = await fileRegressionTickets({
      source, regressions: await collectRegressions(fakeGh(), dir),
    });
    expect(failure.created).toHaveLength(1);
    expect(failure.created[0]!.labels).toEqual(expect.arrayContaining([
      'post-merge-regression', 'revert', 'auto-merge',
    ]));
    expect(failure.created[0]!.description).toContain(`Revert commit: ${SHA}`);
    const repeatedIncomplete = await fileRegressionTickets({
      source, regressions: await collectRegressions(fakeGh('cancelled'), dir),
    });
    expect(repeatedIncomplete.created).toHaveLength(0);
    const repeatedFailure = await fileRegressionTickets({
      source, regressions: await collectRegressions(fakeGh(), dir),
    });
    expect(repeatedFailure.created).toHaveLength(0);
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
