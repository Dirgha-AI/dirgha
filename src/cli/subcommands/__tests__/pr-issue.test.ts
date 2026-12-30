import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../../../git/runner.js';
import type { IssueGhRunner, IssueGitRunner } from '../../../pr/index.js';
import { parseFlags } from '../../flags.js';
import { runFromIssue } from '../pr.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return { exitCode: 0, stdout: '', stderr: '', ...overrides };
}

const ISSUE_JSON = JSON.stringify({
  number: 42,
  title: 'Fix: crash on empty input!',
  body: 'Steps to reproduce:\n1. Run with no args',
  labels: [{ name: 'bug' }],
  url: 'https://github.com/Dirgha-AI/dirgha/issues/42',
  author: { login: 'salikshah' },
  state: 'OPEN',
});

describe('dirgha pr from-issue', () => {
  let directory: string;
  let issuePath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-issue-'));
    issuePath = join(directory, 'issue.json');
    await writeFile(issuePath, ISSUE_JSON, 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('drafts the branch and PR body from an issue file without creating anything', async () => {
    const gitCalls: string[][] = [];
    const gitRunner: IssueGitRunner = async (_command, args) => {
      gitCalls.push(args);
      return result();
    };
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags([`--issue-file=${issuePath}`]).flags,
        [],
        directory,
        { gitRunner },
      );
      expect(code).toBe(0);
      expect(gitCalls).toEqual([]);
      expect(cap.stdout).toContain('Issue #42: Fix: crash on empty input!');
      expect(cap.stdout).toContain('Branch: issue/42-fix-crash-on-empty-input (base main)');
      expect(cap.stdout).toContain('PR title: Fix: crash on empty input!');
      expect(cap.stdout).toContain('Closes #42');
      expect(cap.stdout).toContain('Dry run: nothing was created.');
      expect(cap.stdout).toContain('git switch -c issue/42-fix-crash-on-empty-input');
      expect(cap.stdout).toContain('dirgha pr open --base=main --apply');
    } finally {
      cap.restore();
    }
  });

  it('returns the issue, draft and applied flag as JSON', async () => {
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags([`--issue-file=${issuePath}`, '--json']).flags,
        [],
        directory,
      );
      expect(code).toBe(0);
      const payload = JSON.parse(cap.stdout);
      expect(payload.issue).toMatchObject({ number: 42, title: 'Fix: crash on empty input!' });
      expect(payload.draft).toMatchObject({
        branch: 'issue/42-fix-crash-on-empty-input',
        base: 'main',
        title: 'Fix: crash on empty input!',
      });
      expect(payload.draft.body).toContain('Closes #42');
      expect(payload.applied).toBe(false);
      expect(payload.branchCreated).toBeUndefined();
    } finally {
      cap.restore();
    }
  });

  it('creates the branch with --apply and reports it', async () => {
    const gitCalls: string[][] = [];
    const gitRunner: IssueGitRunner = async (_command, args) => {
      gitCalls.push(args);
      if (args[0] === 'rev-parse') return result({ exitCode: 1 });
      return result({ stdout: "Switched to a new branch 'issue/42-fix-crash-on-empty-input'" });
    };
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags([`--issue-file=${issuePath}`, '--apply', '--json']).flags,
        [],
        directory,
        { gitRunner },
      );
      expect(code).toBe(0);
      expect(gitCalls).toEqual([
        ['rev-parse', '--verify', '--quiet', 'refs/heads/issue/42-fix-crash-on-empty-input'],
        ['switch', '-c', 'issue/42-fix-crash-on-empty-input'],
      ]);
      const payload = JSON.parse(cap.stdout);
      expect(payload.applied).toBe(true);
      expect(payload.branchCreated).toEqual({
        created: true,
        detail: "Switched to a new branch 'issue/42-fix-crash-on-empty-input'",
      });
    } finally {
      cap.restore();
    }
  });

  it('lets --dry-run win over --apply', async () => {
    const gitCalls: string[][] = [];
    const gitRunner: IssueGitRunner = async (_command, args) => {
      gitCalls.push(args);
      return result();
    };
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags([`--issue-file=${issuePath}`, '--apply', '--dry-run']).flags,
        [],
        directory,
        { gitRunner },
      );
      expect(code).toBe(0);
      expect(gitCalls).toEqual([]);
      expect(cap.stdout).toContain('Dry run: nothing was created.');
    } finally {
      cap.restore();
    }
  });

  it('reads the issue through gh when no issue file is given', async () => {
    const ghCalls: string[][] = [];
    const ghRunner: IssueGhRunner = async (args) => {
      ghCalls.push(args);
      return result({ stdout: ISSUE_JSON });
    };
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags(['--base=develop', '--branch=feat/issue-42', '--json']).flags,
        ['42'],
        directory,
        { ghRunner },
      );
      expect(code).toBe(0);
      expect(ghCalls).toEqual([
        ['issue', 'view', '42', '--json', 'number,title,body,labels,url,author,state'],
      ]);
      const payload = JSON.parse(cap.stdout);
      expect(payload.draft).toMatchObject({ branch: 'feat/issue-42', base: 'develop' });
    } finally {
      cap.restore();
    }
  });

  it('treats --apply=true as applied and rejects valueless or conflicting flags', async () => {
    const gitCalls: string[][] = [];
    const gitRunner: IssueGitRunner = async (_command, args) => {
      gitCalls.push(args);
      if (args[0] === 'rev-parse') return result({ exitCode: 1 });
      return result({ stdout: "Switched to a new branch 'issue/42-fix-crash-on-empty-input'" });
    };
    const cap = captureOutput();
    try {
      const code = await runFromIssue(
        parseFlags([`--issue-file=${issuePath}`, '--apply=true', '--json']).flags,
        [],
        directory,
        { gitRunner },
      );
      expect(code).toBe(0);
      expect(gitCalls.map((args) => args[0])).toEqual(['rev-parse', 'switch']);
      expect(JSON.parse(cap.stdout).applied).toBe(true);
    } finally {
      cap.restore();
    }
    const cases: Array<[string[], string]> = [
      [[`--issue-file=${issuePath}`, '--apply=false'], '--apply is a switch and takes no value.'],
      [[`--issue-file=${issuePath}`, '--branch'], '--branch requires a value.'],
      [[`--issue-file=${issuePath}`, '--base'], '--base requires a value.'],
      [['--issue-file'], '--issue-file requires a value.'],
      [[`--issue-file=${issuePath}`, '42'], 'Pass either an issue number or --issue-file, not both.'],
    ];
    for (const [argv, message] of cases) {
      const bad = captureOutput();
      try {
        const code = await runFromIssue(parseFlags(argv).flags, argv.includes('42') ? ['42'] : [], directory);
        expect(code).toBe(1);
        expect(bad.stderr).toContain(message);
      } finally {
        bad.restore();
      }
    }
  });

  it('fails closed on a missing issue number, bad issue file or existing branch', async () => {
    const cap = captureOutput();
    try {
      expect(await runFromIssue(parseFlags([]).flags, [], directory)).toBe(1);
      expect(cap.stderr).toContain('Usage: dirgha pr from-issue <number>');
    } finally {
      cap.restore();
    }
    const badFile = join(directory, 'bad.json');
    await writeFile(badFile, '{ not json', 'utf8');
    const badCap = captureOutput();
    try {
      expect(
        await runFromIssue(parseFlags([`--issue-file=${badFile}`]).flags, [], directory),
      ).toBe(1);
      expect(badCap.stderr).toContain('is not valid JSON');
    } finally {
      badCap.restore();
    }
    const exists: IssueGitRunner = async () => result({ exitCode: 0 });
    const existsCap = captureOutput();
    try {
      expect(
        await runFromIssue(
          parseFlags([`--issue-file=${issuePath}`, '--apply']).flags,
          [],
          directory,
          { gitRunner: exists },
        ),
      ).toBe(1);
      expect(existsCap.stderr).toContain('already exists');
    } finally {
      existsCap.restore();
    }
  });
});
