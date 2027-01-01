import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LinearCodeError, buildLinearCodePrompt, linearCodeArgv, listLinearCodeEnvironments,
  loadLinearCodeConfiguration, parseLinearCodeConfiguration, selectLinearCodeEnvironment,
  type LinearCodeConfiguration, type LinearCodeInput,
} from '../linear-code.js';

const exec = promisify(execFile);
const dirs: string[] = [];
const OLD_HOME = process.env.HOME;
afterEach(() => { process.env.HOME = OLD_HOME; });

async function temporary(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
async function repository(): Promise<string> {
  const root = await temporary('dirgha-linear-code-repo-');
  await exec('git', ['init', '--initial-branch=main'], { cwd: root });
  await exec('git', ['config', 'user.email', 'linear-code-tests@example.invalid'], { cwd: root });
  await exec('git', ['config', 'user.name', 'Linear Code Tests'], { cwd: root });
  await writeFile(path.join(root, 'tracked.txt'), 'base\n');
  await exec('git', ['add', 'tracked.txt'], { cwd: root });
  await exec('git', ['commit', '-m', 'Initial fixture'], { cwd: root });
  return root;
}
function configuration(root: string, patch: Record<string, unknown> = {}): LinearCodeConfiguration {
  return parseLinearCodeConfiguration({ version: 1, environments: [{ id: 'repo-one', repository: root, issues: ['ENG', 'B2'], commands: { implement: ['agent', '{{prompt}}'], test: ['test'] }, ...patch }] });
}
function input(patch: Partial<LinearCodeInput> = {}): LinearCodeInput {
  return { action: 'created', sessionId: 'session-1', issue: { id: 'issue', identifier: 'eng-123', title: 'Title' }, prompt: 'Implement the issue', ...patch };
}
const successCommand = vi.fn(async (_command: LinearCodeCommandInput) => ({ stdout: 'ok', stderr: '' }));
afterEach(() => { successCommand.mockClear(); });

describe('Linear Code profile parsing and selection', () => {
  it('resolves repository paths relative to its profile and requires version 1', async () => {
    const dir = await temporary('dirgha-linear-code-config-');
    await mkdir(path.join(dir, 'repository'));
    await writeFile(path.join(dir, 'environments.json'), JSON.stringify({ version: 1, environments: [{ id: 'alpha', repository: 'repository', issues: ['eng'] }] }));
    const loaded = await loadLinearCodeConfiguration(path.join(dir, 'environments.json'));
    expect(loaded.environments[0]!.repository).toBe(path.join(dir, 'repository'));
    expect(() => parseLinearCodeConfiguration({ version: 2, environments: [] })).toThrow(/version/);
  });

  it.each([
    { version: 1, environments: { id: 'bad' } },
    { version: 1, environments: [{ id: 'bad/name', repository: 'r', issues: ['ENG'] }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', env: { NPM_TOKEN: 'secret' } }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', prepareEnv: ['PATH'] }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', prepare: [['echo'], []] }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', commands: { implement: 'do all the work' } }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', issues: ['EN*'] }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', issues: ['ENG'], archived: 'false' }] },
    { version: 1, environments: [{ id: 'one', repository: 'r', issues: ['ENG'] }, { id: 'two', repository: 'other', issues: ['eng'] }] },
    { version: 1, environments: [{ id: 'r', repository: 'r', issues: ['ENG'] }, { id: 'r', repository: 'r', issues: ['B2'] }] },
  ])('rejects malformed or ambiguous configuration %#', value => {
    expect(() => parseLinearCodeConfiguration(value)).toThrow(LinearCodeError);
  });

  it('selects the issue prefix case-insensitively, unique default, explicit environment and archived state', () => {
    const config = configuration('/repo');
    expect(selectLinearCodeEnvironment(config, { identifier: 'ENG-123' })?.id).toBe('repo-one');
    expect(selectLinearCodeEnvironment(config, { identifier: 'B2-123' })?.id).toBe('repo-one');
    expect(selectLinearCodeEnvironment(config).id).toBe('repo-one');
    expect(() => selectLinearCodeEnvironment(config, { identifier: 'OTHER-123' })).toThrow(/matches 0/);
    const archived = configuration('/repo', { archived: true });
    expect(listLinearCodeEnvironments(archived)).toHaveLength(0);
    expect(listLinearCodeEnvironments(archived, true)).toHaveLength(1);
    expect(() => selectLinearCodeEnvironment(archived)).toThrow();
    const two = parseLinearCodeConfiguration({ version: 1, environments: [
      config.environments[0]!, {...config.environments[0]!, id: 'repo-two', repository: '/repo-two', issues: ['OPS']}
    ] });
    expect(() => selectLinearCodeEnvironment(two, { identifier: 'OTHER-123' })).toThrow(/matches 0/);
    expect(selectLinearCodeEnvironment(two, { identifier: 'OPS-1' }).id).toBe('repo-two');
    expect(() => selectLinearCodeEnvironment(two)).toThrow(/Select an environment/);
    expect(() => selectLinearCodeEnvironment(two, { identifier: 'ENG-123' }, 'repo-two')).toThrow(/not session environment/);
    expect(selectLinearCodeEnvironment(two, { identifier: 'OPS-1' }, 'repo-two').id).toBe('repo-two');
  });

  it('passes prompt, issue and guidance as individual argv values, never through a shell', () => {
    const value = input({ prompt: 'Fix; $(do not run) {{issue}}' });
    const config = configuration('/repo', { guidance: 'Repository rules' });
    const prompt = buildLinearCodePrompt(value, config.environments[0]!);
    expect(prompt).toBe('eng-123\nTitle\n\nFix; $(do not run) {{issue}}\nRepository rules');
    expect(buildLinearCodePrompt(input({ issue: undefined }), config.environments[0]!)).toBe('Implement the issue\nRepository rules');
    expect(linearCodeArgv(['prepare', '{{issue}}'], prompt, value.issue, undefined, false)).toEqual(['prepare', 'eng-123']);
    expect(linearCodeArgv(['agent', '{{prompt}}', '{{issue}}', '{{guidance}}'], prompt, value.issue, 'Repository rules').slice(1)).toEqual([prompt, 'eng-123', 'Repository rules']);
    expect(linearCodeArgv(['agent'], prompt, value.issue).at(-1)).toBe(prompt);
  });
});

