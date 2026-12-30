import { describe, expect, it } from 'vitest';
import type { CommandResult } from '../../git/runner.js';
import {
  createIssueBranch,
  draftBranchName,
  draftIssuePr,
  fetchIssue,
  IssueDraftError,
  parseIssueDetails,
  slugifyTitle,
  type IssueDetails,
  type IssueGhRunner,
  type IssueGitRunner,
} from '../issue.js';

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return { exitCode: 0, stdout: '', stderr: '', ...overrides };
}

const ISSUE: IssueDetails = {
  number: 42,
  title: 'Fix: crash on empty input!',
  body: 'Steps to reproduce:\n1. Run with no args\n2. Crash',
  labels: ['bug', 'cli'],
  url: 'https://github.com/Dirgha-AI/dirgha/issues/42',
  author: 'salikshah',
  state: 'OPEN',
};

describe('parseIssueDetails', () => {
  it('parses gh issue view JSON with label objects and author login', () => {
    const parsed = parseIssueDetails({
      number: 42,
      title: '  Fix crash  ',
      body: 'Body text',
      labels: [{ name: 'bug' }, { name: ' cli ' }, 'docs'],
      url: 'https://github.com/Dirgha-AI/dirgha/issues/42',
      author: { login: 'salikshah' },
      state: 'OPEN',
    });
    expect(parsed).toEqual({
      number: 42,
      title: 'Fix crash',
      body: 'Body text',
      labels: ['bug', 'cli', 'docs'],
      url: 'https://github.com/Dirgha-AI/dirgha/issues/42',
      author: 'salikshah',
      state: 'OPEN',
    });
  });

  it('accepts a null body and missing optional fields', () => {
    const parsed = parseIssueDetails({ number: 7, title: 'Minimal', body: null, labels: [] });
    expect(parsed).toEqual({ number: 7, title: 'Minimal', body: '', labels: [] });
  });

  it('rejects non-objects, bad numbers and missing titles', () => {
    expect(() => parseIssueDetails(null)).toThrow(IssueDraftError);
    expect(() => parseIssueDetails([])).toThrow('Issue data must be a JSON object.');
    expect(() => parseIssueDetails({ number: 0, title: 'x' })).toThrow('positive integer number');
    expect(() => parseIssueDetails({ number: 1.5, title: 'x' })).toThrow('positive integer number');
    expect(() => parseIssueDetails({ number: 3, title: '   ' })).toThrow('Issue #3 has no title.');
  });
});

describe('slugifyTitle and draftBranchName', () => {
  it('builds a lowercase dashed slug', () => {
    expect(slugifyTitle('Fix: crash on empty input!')).toBe('fix-crash-on-empty-input');
    expect(slugifyTitle('  ---  ')).toBe('issue');
    expect(slugifyTitle('Ünïcode & symbols')).toBe('n-code-symbols');
  });

  it('truncates long slugs without a trailing dash', () => {
    const slug = slugifyTitle('a very long title that keeps going and going past the limit', 20);
    expect(slug.length).toBeLessThanOrEqual(20);
    expect(slug.endsWith('-')).toBe(false);
  });

  it('names the branch issue/<number>-<slug>', () => {
    expect(draftBranchName(ISSUE)).toBe('issue/42-fix-crash-on-empty-input');
  });
});

describe('draftIssuePr', () => {
  it('drafts a PR title, body with Closes #n, labels, url and next steps', () => {
    const draft = draftIssuePr(ISSUE);
    expect(draft.branch).toBe('issue/42-fix-crash-on-empty-input');
    expect(draft.base).toBe('main');
    expect(draft.title).toBe('Fix: crash on empty input!');
    expect(draft.body).toContain('## Summary');
    expect(draft.body).toContain('Fixes issue #42: Fix: crash on empty input!');
    expect(draft.body).toContain('### Issue context');
    expect(draft.body).toContain('1. Run with no args');
    expect(draft.body).toContain('Labels: bug, cli');
    expect(draft.body).toContain('Issue: https://github.com/Dirgha-AI/dirgha/issues/42');
    expect(draft.body.trimEnd().endsWith('Closes #42')).toBe(true);
    expect(draft.commitMessage).toBe('Fix: crash on empty input! (#42)');
    expect(draft.nextSteps.some((step) => step.includes('dirgha pr open --base=main --apply'))).toBe(true);
    expect(draft.nextSteps.some((step) => step.includes('dirgha pr review --base=main --security --post'))).toBe(true);
  });

  it('honours --base and --branch and truncates long titles and bodies', () => {
    const long = { ...ISSUE, title: 'x'.repeat(200), body: 'y'.repeat(5000) };
    const draft = draftIssuePr(long, { base: 'develop', branch: 'feat/issue-42', maxBodyChars: 100 });
    expect(draft.base).toBe('develop');
    expect(draft.branch).toBe('feat/issue-42');
    expect(draft.title.length).toBe(120);
    expect(draft.title.endsWith('…')).toBe(true);
    expect(draft.body).toContain('…');
    expect(draft.body.length).toBeLessThan(500);
  });

  it('omits the context section when the issue has no body', () => {
    const draft = draftIssuePr({ ...ISSUE, body: '', labels: [], url: undefined });
    expect(draft.body).not.toContain('### Issue context');
    expect(draft.body).not.toContain('Labels:');
    expect(draft.body).toContain('Closes #42');
  });

  it('rejects unsafe branch names', () => {
    expect(() => draftIssuePr(ISSUE, { branch: '-bad' })).toThrow('Invalid branch name');
    expect(() => draftIssuePr(ISSUE, { branch: 'a..b' })).toThrow('Invalid branch name');
    expect(() => draftIssuePr(ISSUE, { branch: 'has space' })).toThrow('Invalid branch name');
    expect(() => draftIssuePr(ISSUE, { branch: 'trailing/' })).toThrow('Invalid branch name');
  });
});

describe('fetchIssue', () => {
  it('calls gh issue view with the expected fields and parses the reply', async () => {
    const calls: string[][] = [];
    const runner: IssueGhRunner = async (args) => {
      calls.push(args);
      return result({
        stdout: JSON.stringify({
          number: 42,
          title: 'Fix crash',
          body: 'Body',
          labels: [{ name: 'bug' }],
          url: 'https://github.com/Dirgha-AI/dirgha/issues/42',
          author: { login: 'salikshah' },
          state: 'OPEN',
        }),
      });
    };
    const issue = await fetchIssue(runner, '/repo', 42);
    expect(calls).toEqual([
      ['issue', 'view', '42', '--json', 'number,title,body,labels,url,author,state'],
    ]);
    expect(issue).toMatchObject({ number: 42, title: 'Fix crash', labels: ['bug'], author: 'salikshah' });
  });

  it('fails closed on a gh error, invalid JSON or bad number', async () => {
    const failing: IssueGhRunner = async () => result({ exitCode: 1, stderr: 'issue not found' });
    await expect(fetchIssue(failing, '/repo', 9)).rejects.toThrow('gh issue view 9 failed: issue not found');
    const garbage: IssueGhRunner = async () => result({ stdout: 'not json' });
    await expect(fetchIssue(garbage, '/repo', 9)).rejects.toThrow('returned invalid JSON');
    await expect(fetchIssue(garbage, '/repo', 0)).rejects.toThrow('positive integer');
  });
});

describe('createIssueBranch', () => {
  it('creates the branch when it does not exist yet', async () => {
    const calls: string[][] = [];
    const runner: IssueGitRunner = async (_command, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return result({ exitCode: 1 });
      return result({ stdout: "Switched to a new branch 'issue/42-fix'" });
    };
    const created = await createIssueBranch(runner, '/repo', 'issue/42-fix');
    expect(created).toEqual({ created: true, detail: "Switched to a new branch 'issue/42-fix'" });
    expect(calls).toEqual([
      ['rev-parse', '--verify', '--quiet', 'refs/heads/issue/42-fix'],
      ['switch', '-c', 'issue/42-fix'],
    ]);
  });

  it('fails closed when the branch already exists or git switch fails', async () => {
    const exists: IssueGitRunner = async () => result({ exitCode: 0 });
    await expect(createIssueBranch(exists, '/repo', 'issue/42-fix')).rejects.toThrow(
      "Branch 'issue/42-fix' already exists",
    );
    const failing: IssueGitRunner = async (_command, args) =>
      args[0] === 'rev-parse' ? result({ exitCode: 1 }) : result({ exitCode: 128, stderr: 'dirty' });
    await expect(createIssueBranch(failing, '/repo', 'issue/42-fix')).rejects.toThrow(
      'git switch -c issue/42-fix failed: dirty',
    );
  });
});
