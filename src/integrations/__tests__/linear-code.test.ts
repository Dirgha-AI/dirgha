import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allocateLinearCodeSession, buildLinearCodePrompt, linearCodeArgv,
  LinearCodeCommandError, LinearCodeError, listLinearCodeEnvironments,
  loadLinearCodeConfiguration, loadLinearCodeSessionState, parseLinearCodeConfiguration,
  runLinearCodeArgv, runLinearCodeSession, selectLinearCodeEnvironment, withLinearCodeSessionLock,
  validateLinearCodeTimeout, LINEAR_CODE_MAX_TIMEOUT_MS,
  type LinearCodeCommandInput, type LinearCodeConfiguration, type LinearCodeInput,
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
async function repository(tracked = 'base'): Promise<string> {
  const root = await temporary('dirgha-linear-code-repo-');
  await exec('git', ['init', '--initial-branch=main'], { cwd: root });
  await exec('git', ['config', 'user.email', 'linear-code-tests@example.invalid'], { cwd: root });
  await exec('git', ['config', 'user.name', 'Linear Code Tests'], { cwd: root });
  await writeFile(path.join(root, 'tracked.txt'), `${tracked}\n`);
  await exec('git', ['add', 'tracked.txt'], { cwd: root });
  // Fixed dates keep fixture commits deterministic: two equal fixtures share a
  // commit id, and two distinct fixtures differ, regardless of wall-clock time.
  await exec('git', ['commit', '-m', 'Initial fixture'], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
  });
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

describe('Linear Code session allocation and execution', () => {
  it('prepares, implements and tests in a real isolated worktree; preserves main and uncommitted changes', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    await writeFile(path.join(root, '.gitignore'), '.local\n');
    await writeFile(path.join(root, '.local'), 'must not copy\n');
    await writeFile(path.join(root, 'tracked.txt'), 'local uncommitted edit\n');
    await exec('git', ['add', '.gitignore'], { cwd: root });
    await exec('git', ['commit', '-m', 'add ignore'], { cwd: root });
    const options = { worktreeRoot, env: { PATH: process.env.PATH, LINEAR_API_KEY: 'never-in-child', SETUP_SECRET: 'setup-only', SETUP_ONLY: 'preparation-credential' }, runCommand: successCommand };
    const config = configuration(root, { prepare: [['install', '--offline']], prepareEnv: ['SETUP_SECRET', 'SETUP_ONLY'], env: { CI: 'true' } });
    const allocation = await allocateLinearCodeSession(config, input(), options);
    expect(allocation.workspace.startsWith(root + path.sep)).toBe(false);
    expect(successCommand).not.toHaveBeenCalled();
    await runLinearCodeSession(config, allocation, input(), options);
    const commands = successCommand.mock.calls.map(([call]) => call);
    expect(commands.map(call => call.phase)).toEqual(['prepare', 'implement', 'test']);
    for (const command of commands) expect(command.cwd).toBe(allocation.workspace);
    expect(commands[0]!.env.SETUP_ONLY).toBe('preparation-credential');
    expect(commands[0]!.env.SETUP_SECRET).toBe('setup-only');
    for (const command of commands.slice(1)) {
      expect(command.env.SETUP_SECRET).toBeUndefined();
      expect(command.env.SETUP_ONLY).toBeUndefined();
      expect(command.env.LINEAR_API_KEY).toBeUndefined();
      expect(command.env.CI).toBe('true');
    }
    expect(commands[1]!.argv.at(-1)).toContain('Implement the issue');
    expect(allocation.testExecuted).toBe(true);
    expect(allocation.steps.map(step => step.executable)).toEqual(['install', 'agent', 'test']);
    await expect(readFile(path.join(allocation.workspace, '.local'), 'utf8')).rejects.toThrow();
    expect(await readFile(path.join(root, 'tracked.txt'), 'utf8')).toBe('local uncommitted edit\n');
    expect((await exec('git', ['status', '--porcelain=v1'], { cwd: root })).stdout.trim()).toBe('M tracked.txt');
    successCommand.mockClear();
  }, 15_000);

  it('resumes the same prepared checkout for investigate without rerunning setup', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    const config = configuration(root, { prepare: [['install']], commands: { implement: ['implement'], investigate: ['investigate'] } });
    const options = { worktreeRoot, runCommand: successCommand };
    const first = await allocateLinearCodeSession(config, input(), options);
    await runLinearCodeSession(config, first, input(), options);
    successCommand.mockClear();
    const followup = input({ action: 'prompted', sessionId: first.workspace.split(path.sep).at(-1), prompt: 'Trace the error' });
    const resumed = await allocateLinearCodeSession(config, followup, options);
    expect(resumed.workspace).toBe(first.workspace);
    expect(resumed.prepared).toBe(true);
    await runLinearCodeSession(config, resumed, followup, options);
    expect(successCommand.mock.calls.map(([call]) => call.phase)).toEqual(['investigate']);
    const saved = JSON.parse(await readFile(path.join(worktreeRoot, 'session-1.json'), 'utf8')) as { environmentId: string; env?: unknown };
    expect(saved.environmentId).toBe('repo-one');
    expect(saved.env).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('LINEAR_API_KEY');
  }, 15_000);

  it('does not run implement or test when preparation fails; preserved state can be diagnosed', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    // Do not depend on an npm cache miss to make this fixture fail: cached npm
    // ci can succeed and would also violate the offline suite's network rule.
    const config = configuration(root, { prepare: [[process.execPath, '-e', 'process.exit(7)']] });
    const options = { worktreeRoot };
    const allocation = await allocateLinearCodeSession(config, input(), options);
    await expect(runLinearCodeSession(config, allocation, input(), options)).rejects.toMatchObject({ name: 'LinearCodeCommandError', phase: 'prepare', exitCode: 7 });
    expect(allocation.prepared).toBe(false);
    expect(allocation.steps).toEqual([]);
    expect(await readFile(path.join(allocation.workspace, 'tracked.txt'), 'utf8')).toBe('base\n');
    const resumed = await loadLinearCodeSessionState(config, input(), options);
    expect(resumed?.prepared).toBe(false);
  }, 15_000);

  it('records failed preparation with its phase and exit status', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    const config = configuration(root, { prepare: [[process.execPath, '-e', 'process.exit(9)']] });
    const allocation = await allocateLinearCodeSession(config, input(), { worktreeRoot });
    await expect(runLinearCodeSession(config, allocation, input(), { worktreeRoot })).rejects.toMatchObject({ phase: 'prepare', exitCode: 9 });
    const state = await loadLinearCodeSessionState(config, input(), { worktreeRoot });
    expect(state?.status).toBe('failed');
    expect(state?.lastError).toEqual({ phase: 'prepare', message: expect.stringContaining('9'), exitCode: 9 });
  });

  it('propagates a failing test rather than treating an agent response as success', async () => {
    const root = await repository();
    const config = configuration(root);
    const options = { worktreeRoot: await temporary('dirgha-linear-code-worktrees-'), runCommand: vi.fn(async (command: LinearCodeCommandInput) => {
      if (command.phase === 'test') throw new LinearCodeCommandError('assertion failed', command.phase, 7, command.cwd);
      return { stdout: 'implementation ok', stderr: '' };
    }) };
    const allocation = await allocateLinearCodeSession(config, input(), options);
    await expect(runLinearCodeSession(config, allocation, input(), options)).rejects.toMatchObject({ phase: 'test', exitCode: 7 });
    expect(allocation.testExecuted).toBe(false);
    expect(allocation.lastError).toEqual({ phase: 'test', message: 'assertion failed', exitCode: 7 });
    expect(allocation.steps.map(step => step.phase)).toEqual(['implement']);
  }, 15_000);

  it('uses an injected internal Dirgha adapter when commands are omitted, with no inferred test pass', async () => {
    const root = await repository();
    const config = configuration(root, { commands: {} });
    const agent = vi.fn(async () => ({ stdout: 'agent did work', stderr: '' }));
    const options = { worktreeRoot: await temporary('dirgha-linear-code-worktrees-'), agent, runCommand: successCommand };
    const allocation = await allocateLinearCodeSession(config, input(), options);
    await runLinearCodeSession(config, allocation, input(), options);
    expect(agent).toHaveBeenCalledOnce();
    expect(agent.mock.calls[0]![0].argv.slice(0, 2)).toEqual(['dirgha-internal-agent', expect.stringContaining('Implement the issue')]);
    expect(allocation.testExecuted).toBe(false);
    expect(allocation.steps.map(step => step.phase)).toEqual(['implement']);
    expect(successCommand).not.toHaveBeenCalled();
  }, 15_000);

  it('fails an explicit test without a configured command instead of claiming success', async () => {
    const root = await repository();
    const config = configuration(root, { commands: { implement: ['agent'] } });
    const options = { worktreeRoot: await temporary('dirgha-linear-code-worktrees-'), agent: successCommand };
    const testInput = input({ mode: 'test', prompt: '' });
    const allocation = await allocateLinearCodeSession(config, testInput, options);
    await expect(runLinearCodeSession(config, allocation, testInput, options)).rejects.toThrow(/explicit test command/);
    expect(allocation.status).toBe('ready');
    expect(allocation.testExecuted).toBe(false);
    expect(successCommand).not.toHaveBeenCalled();
  });

  it('resumes by session id without reselecting among multiple repositories', async () => {
    const root = await repository();
    const otherRoot = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    const config = parseLinearCodeConfiguration({ version: 1, environments: [
      { id: 'one', repository: root, issues: ['ENG'] },
      { id: 'two', repository: otherRoot, issues: ['OPS'] },
    ] });
    await allocateLinearCodeSession(config, input(), { worktreeRoot });
    const resumed = await allocateLinearCodeSession(config, input({ issue: undefined, mode: 'test', prompt: '' }), { worktreeRoot });
    expect(resumed.environmentId).toBe('one');
    expect(resumed.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    const reassigned = parseLinearCodeConfiguration({ version: 1, environments: [{ id: 'one', repository: otherRoot, issues: ['ENG'] }] });
    await expect(loadLinearCodeSessionState(reassigned, input(), { worktreeRoot })).rejects.toThrow(/does not belong/);
  });

  it('rejects a resumed session redirected to another issue or environment', async () => {
    const root = await repository();
    const otherRoot = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    const config = parseLinearCodeConfiguration({ version: 1, environments: [
      { id: 'repo-one', repository: root, issues: ['ENG'] },
      { id: 'repo-two', repository: otherRoot, issues: ['DESIGN'] },
    ] });
    await allocateLinearCodeSession(config, input(), { worktreeRoot });
    await expect(allocateLinearCodeSession(config, input({ issue: { identifier: 'DESIGN-2' } }), { worktreeRoot })).rejects.toThrow(/bound to issue/);
    await expect(allocateLinearCodeSession(config, input({ issue: { identifier: 'ENG-456' } }), { worktreeRoot })).rejects.toThrow(/not ENG-456/);
    await expect(allocateLinearCodeSession(config, input(), { worktreeRoot, environmentId: 'repo-two' })).rejects.toThrow(/belongs to environment/);
    await expect(allocateLinearCodeSession(config, input({ issue: { id: 'another-id', identifier: 'ENG-123' } }), { worktreeRoot })).rejects.toThrow(/different Linear issue/);
    await expect(allocateLinearCodeSession(config, input({ issue: undefined }), { worktreeRoot, environmentId: 'repo-two' })).rejects.toThrow(/belongs to environment/);
  });

  it('restores the exact bound issue, including placeholders, on an issue-less resume', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-bound-issue-');
    const config = configuration(root, { prepare: [['prepare', '{{issue}}']], commands: { investigate: ['investigate', '{{issue}}', '{{title}}'] } });
    await allocateLinearCodeSession(config, input(), { worktreeRoot });
    const withoutIssue = input({ issue: undefined, action: 'prompted', prompt: 'Keep the issue context' });
    const resumed = await allocateLinearCodeSession(config, withoutIssue, { worktreeRoot });
    expect(resumed.issue).toEqual({ id: 'issue', identifier: 'ENG-123', title: 'Title' });
    await runLinearCodeSession(config, resumed, withoutIssue, { worktreeRoot, runCommand: successCommand });
    const commands = successCommand.mock.calls.map(([call]) => call);
    expect(commands[0]!.argv).toEqual(['prepare', 'ENG-123']);
    expect(commands[1]!.argv[1]).toBe('ENG-123');
    expect(commands[1]!.argv[2]).toBe('Title');
    expect(commands[1]!.cwd).toBe(resumed.workspace);
    for (const command of commands) expect(command.env.LINEAR_CODE_ISSUE).toBe('ENG-123');
  }, 15_000);

  it('resumes through a symlinked worktree root using one canonical address', async () => {
    const root = await repository();
    const parent = await temporary('dirgha-linear-code-canonical-root-');
    const worktreeRoot = path.join(parent, 'actual');
    const alias = path.join(parent, 'alias');
    await mkdir(worktreeRoot);
    await symlink(worktreeRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const config = configuration(root);
    const allocation = await allocateLinearCodeSession(config, input(), { worktreeRoot: alias });
    expect(allocation.workspace).toBe(path.join(worktreeRoot, 'session-1'));
    const resumed = await allocateLinearCodeSession(config, input(), { worktreeRoot: alias });
    expect(resumed.workspace).toBe(allocation.workspace);
    expect(JSON.parse(await readFile(path.join(worktreeRoot, 'session-1.json'), 'utf8'))).toMatchObject({ workspace: allocation.workspace });
  }, 15_000);

  it('rejects a repository subdirectory instead of creating a nested worktree', async () => {
    const root = await repository();
    const nested = path.join(root, 'nested');
    await mkdir(nested);
    const config = configuration(nested);
    await expect(allocateLinearCodeSession(config, input(), { worktreeRoot: await temporary('dirgha-linear-code-outside-') })).rejects.toThrow(/must name the repository root/);
  });

  it.each(['inside', '..inside'])('rejects in-repository session root %s before locking or allocation creates it', async (name) => {
    const root = await repository();
    const worktreeRoot = path.join(root, name);
    const config = configuration(root);
    const operation = vi.fn(async () => undefined);
    await expect(withLinearCodeSessionLock(config, input(), { worktreeRoot }, operation))
      .rejects.toThrow(/must resolve outside the repository/);
    expect(operation).not.toHaveBeenCalled();
    await expect(allocateLinearCodeSession(config, input(), { worktreeRoot }))
      .rejects.toThrow(/must resolve outside the repository/);
    expect(existsSync(worktreeRoot)).toBe(false);
    expect(existsSync(path.join(worktreeRoot, 'session-1'))).toBe(false);
    expect((await exec('git', ['status', '--porcelain=v1'], { cwd: root })).stdout.trim()).toBe('');
  });

  it('rejects an in-repository custom state file before locking creates it', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-state-outside-');
    const stateFile = path.join(root, 'internal', 'session-1.json');
    const operation = vi.fn(async () => undefined);
    await expect(withLinearCodeSessionLock(configuration(root), input(), { worktreeRoot, stateFile }, operation))
      .rejects.toThrow(/must resolve outside the repository/);
    expect(operation).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(stateFile))).toBe(false);
    expect(existsSync(path.join(worktreeRoot, 'session-1'))).toBe(false);
    expect((await exec('git', ['status', '--porcelain=v1'], { cwd: root })).stdout.trim()).toBe('');
  });

  it('rejects a repository subdirectory before creating a lock in its actual worktree', async () => {
    const root = await repository();
    const nested = path.join(root, 'nested');
    await mkdir(nested);
    const stateFile = path.join(root, 'session-1.json');
    const operation = vi.fn(async () => undefined);
    await expect(withLinearCodeSessionLock(configuration(nested), input(), {
      worktreeRoot: await temporary('dirgha-linear-code-outside-'), stateFile,
    }, operation)).rejects.toThrow(/must name the repository root/);
    expect(operation).not.toHaveBeenCalled();
    expect(existsSync(stateFile)).toBe(false);
    expect(existsSync(`${stateFile}.lock`)).toBe(false);
    expect((await exec('git', ['status', '--porcelain=v1'], { cwd: root })).stdout.trim()).toBe('');
  });

  it('loads absent state without creating its root, then allocates a missing external root', async () => {
    const root = await repository();
    const parent = await temporary('dirgha-linear-code-missing-root-');
    const worktreeRoot = path.join(parent, 'missing', 'worktrees');
    const config = configuration(root);
    await expect(loadLinearCodeSessionState(config, input(), { worktreeRoot })).resolves.toBeUndefined();
    expect(existsSync(worktreeRoot)).toBe(false);
    const allocation = await allocateLinearCodeSession(config, input(), { worktreeRoot });
    expect(allocation.workspace).toBe(path.join(worktreeRoot, 'session-1'));
    expect(await realpath(worktreeRoot)).toBe(worktreeRoot);
    expect((await exec('git', ['status', '--porcelain=v1'], { cwd: root })).stdout.trim()).toBe('');
  });
  it('uses the configured repository despite inherited Git and GIT_* selectors', async () => {
    const root = await repository();
    const otherRoot = await repository('other');
    // Resolve the expected commit before the inherited selectors can redirect
    // Git, and prove the other repository has a different commit to ignore.
    const expectedBase = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
    const otherHead = (await exec('git', ['rev-parse', 'HEAD'], { cwd: otherRoot })).stdout.trim();
    expect(otherHead).not.toBe(expectedBase);
    const previousSelectors = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      GIT: process.env.GIT,
    };
    Object.assign(process.env, { GIT: 'definitely-not-git', GIT_DIR: path.join(otherRoot, '.git'), GIT_WORK_TREE: otherRoot, GIT_COMMON_DIR: path.join(otherRoot, '.git') });
    try {
      const config = configuration(root);
      const worktreeRoot = await temporary('dirgha-linear-code-git-env-');
      const allocation = await allocateLinearCodeSession(config, input(), { worktreeRoot });
      expect(allocation.baseCommit).toBe(expectedBase);
      expect(await readFile(path.join(allocation.workspace, 'tracked.txt'), 'utf8')).toBe('base\n');
    } finally {
      for (const [name, value] of Object.entries(previousSelectors)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('ignores inherited dynamic Git configuration, object paths and hook paths', async () => {
    const root = await repository();
    const otherRoot = await repository();
    const hooks = await temporary('dirgha-linear-code-inherited-hooks-');
    await writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nprintf inherited > inherited-hook-ran\n');
    await chmod(path.join(hooks, 'post-checkout'), 0o700);
    const previous = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.repositoryFormatVersion',
      GIT_CONFIG_VALUE_0: 'not-a-number',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: hooks,
      GIT_CONFIG_PARAMETERS: `'core.hooksPath=${hooks}'`,
      GIT_OBJECT_DIRECTORY: path.join(otherRoot, '.git', 'objects'),
    });
    try {
      // Prove this fixture is poisonous with a disposable worktree, not by
      // changing any ref in the repository allocated by the product. Ordinary
      // Git honours these injected hook paths; the implementation must not.
      const probeRoot = await temporary('dirgha-linear-code-inherited-git-probe-');
      const probeWorkspace = path.join(probeRoot, 'poisoned');
      await exec('git', ['worktree', 'add', '--detach', probeWorkspace, 'HEAD'], { cwd: root, env: process.env });
      expect(await readFile(path.join(probeWorkspace, 'inherited-hook-ran'), 'utf8')).toBe('inherited');
      const allocation = await allocateLinearCodeSession(configuration(root), input(), {
        worktreeRoot: await temporary('dirgha-linear-code-dynamic-git-config-'),
      });
      expect(await readFile(path.join(allocation.workspace, 'tracked.txt'), 'utf8')).toBe('base\n');
      await expect(readFile(path.join(allocation.workspace, 'inherited-hook-ran'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      delete process.env.GIT_CONFIG_COUNT;
      delete process.env.GIT_CONFIG_KEY_0;
      delete process.env.GIT_CONFIG_VALUE_0;
      delete process.env.GIT_CONFIG_KEY_1;
      delete process.env.GIT_CONFIG_VALUE_1;
      delete process.env.GIT_CONFIG_PARAMETERS;
      delete process.env.GIT_OBJECT_DIRECTORY;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('filters inherited runtime injection controls from a real external test command', async () => {
    const root = await repository();
    const config = configuration(root, { commands: {
      test: [process.execPath, '-e', 'console.log(JSON.stringify({ pythonPath: process.env.PYTHONPATH ?? null, pythonStartup: process.env.PYTHONSTARTUP ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, gitConfig: process.env.GIT_CONFIG_PARAMETERS ?? null, preserved: process.env.CI, configured: process.env.ALLOWED_TEST_VALUE }))'],
    }, env: { ALLOWED_TEST_VALUE: 'explicit-profile-value' } });
    const options = {
      worktreeRoot: await temporary('dirgha-linear-code-runtime-filter-'),
      env: {
        PATH: process.env.PATH, CI: 'true', PYTHONPATH: '/injected/python-path',
        PYTHONSTARTUP: '/injected/startup.py', NODE_OPTIONS: '--require=/injected/startup.cjs',
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=/injected/hooks'",
      },
      timeoutMs: 10_000,
    };
    const allocation = await allocateLinearCodeSession(config, input({ mode: 'test', prompt: '' }), options);
    const result = await runLinearCodeSession(config, allocation, input({ mode: 'test', prompt: '' }), options);
    expect(JSON.parse(result.steps[0]!.stdoutTail)).toEqual({
      pythonPath: null, pythonStartup: null, nodeOptions: null, gitConfig: null,
      preserved: 'true', configured: 'explicit-profile-value',
    });
    expect(JSON.stringify(result)).not.toContain('/injected/python-path');
  });

  it('rejects a timer-overflow timeout before starting an external command', async () => {
    const root = await temporary('dirgha-linear-code-overflow-timeout-');
    await expect(runLinearCodeArgv({
      phase: 'test', argv: [process.execPath, '-e', 'require("node:fs").writeFileSync("overflow-started", "yes")'],
      cwd: root, env: { PATH: process.env.PATH }, timeoutMs: LINEAR_CODE_MAX_TIMEOUT_MS + 1,
    })).rejects.toThrow(new RegExp(`no greater than ${LINEAR_CODE_MAX_TIMEOUT_MS}ms`));
    await expect(readFile(path.join(root, 'overflow-started'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([NaN, Infinity, -Infinity, 0, -1, 60_000.1, Number.MAX_SAFE_INTEGER + 1, LINEAR_CODE_MAX_TIMEOUT_MS + 1])(
    'rejects an unsafe worker timeout (%s) before allocation or spawning', async (timeoutMs) => {
      const root = await temporary('dirgha-linear-code-invalid-timeout-');
      const command = {
        phase: 'test' as const,
        argv: [process.execPath, '-e', 'require("node:fs").writeFileSync("invalid-timeout-started", "yes")'],
        cwd: root, env: { PATH: process.env.PATH }, timeoutMs,
      };
      await expect(runLinearCodeArgv(command)).rejects.toThrow(/positive safe integer/);
      await expect(readFile(path.join(root, 'invalid-timeout-started'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      const config = configuration(await repository());
      await expect(allocateLinearCodeSession(config, input(), {
        worktreeRoot: root, timeoutMs,
      })).rejects.toThrow(/positive safe integer/);
      expect(existsSync(path.join(root, 'session-1'))).toBe(false);
    });

  it('still accepts the finite integer 24-hour timeout bound', () => {
    expect(validateLinearCodeTimeout(LINEAR_CODE_MAX_TIMEOUT_MS)).toBe(LINEAR_CODE_MAX_TIMEOUT_MS);
  });

  it('runs a real argv subprocess in the worktree and interpolates no shell syntax', async () => {
    const root = await repository();
    const worktreeRoot = await temporary('dirgha-linear-code-worktrees-');
    const config = configuration(root, { prepare: [[process.execPath, '-e', 'require("node:fs").writeFileSync("ready.txt", process.env.SETUP_SECRET)']], prepareEnv: ['SETUP_SECRET', 'SETUP_ONLY'], commands: { implement: [process.execPath, '-e', 'require("node:fs").writeFileSync("done.txt", process.argv[1] + "\\n" + String(process.env.SETUP_SECRET))', '{{prompt}}'], test: [process.execPath, '-e', 'console.log("tests pass")'] } });
    const allocation = await allocateLinearCodeSession(config, input(), { worktreeRoot, env: { PATH: process.env.PATH, SETUP_SECRET: 'visible only during setup' } });
    await runLinearCodeSession(config, allocation, input(), { worktreeRoot, env: { PATH: process.env.PATH, SETUP_SECRET: 'visible only during setup' } });
    expect(await readFile(path.join(allocation.workspace, 'ready.txt'), 'utf8')).toBe('visible only during setup');
    expect((await readFile(path.join(allocation.workspace, 'done.txt'), 'utf8')).split('\n')).toContain('undefined');
    expect(allocation.steps.find(step => step.phase === 'test')?.stdoutTail).toContain('tests pass');
  }, 15_000);
  it('serializes a session and releases its own lock', async () => {
    const root = await repository();
    const config = configuration(root);
    const worktreeRoot = await temporary('dirgha-linear-code-lock-');
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const begin = new Promise<void>(resolve => { started = resolve; });
    const first = withLinearCodeSessionLock(config, input(), { worktreeRoot }, async () => {
      started();
      await waiting;
      return 'done';
    });
    await begin;
    await expect(withLinearCodeSessionLock(config, input(), { worktreeRoot }, async () => 'unexpected')).rejects.toThrow(/Cannot lock/);
    release();
    await expect(first).resolves.toBe('done');
    await expect(withLinearCodeSessionLock(config, input(), { worktreeRoot }, async () => 'next')).resolves.toBe('next');
  });
});
