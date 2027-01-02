import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createInternalLinearCodeAgent, createLinearCodeSubcommand, LINEAR_CODE_USAGE, normalizeLinearCodeArgv, resolveLinearCodeModel } from '../linear-code.js';
import { runLinearCodeArgv, linearCodeLaunch, LINEAR_CODE_MAX_TIMEOUT_MS } from '../../../integrations/linear-code.js';
import type { LinearCodeCommandInput } from '../../../integrations/linear-code.js';
import type { HeadlessRunOptions } from '../headless-run.js';
import type { DirghaConfig } from '../config.js';

const exec = promisify(execFile);
async function fixture(commands: Record<string, unknown> = {}): Promise<{ config: string; worktrees: string; home: string; repo: string }> {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'dirgha-linear-code-cli-')));
  const repo = path.join(home, 'repo');
  const worktrees = path.join(home, 'worktrees');
  await exec('git', ['init', '--initial-branch=main', repo]);
  await exec('git', ['config', 'user.email', 'linear-code@example.invalid'], { cwd: repo });
  await exec('git', ['config', 'user.name', 'Linear Code Tests'], { cwd: repo });
  await writeFile(path.join(repo, 'file.txt'), 'base\n');
  await exec('git', ['add', 'file.txt'], { cwd: repo });
  await exec('git', ['commit', '-m', 'base'], { cwd: repo });
  const config = path.join(home, 'environments.json');
  await writeFile(config, JSON.stringify({ version: 1, environments: [{ id: 'eng-service', repository: repo, issues: ['ENG'], prepare: [[process.execPath, '-e', 'require("node:fs").writeFileSync("prepared", "yes")']], commands }] }));
  return { config, worktrees, home, repo };
}
function harness(home: string) {
  const out = vi.fn<(text: string) => void>();
  const err = vi.fn<(text: string) => void>();
  const agent = vi.fn(async (_command: LinearCodeCommandInput) => ({ stdout: 'agent response', stderr: '' }));
  const command = createLinearCodeSubcommand({ homeDir: home, env: { PATH: process.env.PATH }, stdout: out, stderr: err, agent });
  return { out, err, agent, run: (args: string[]) => command.run(args, { cwd: home }) };
}

describe('linear-code CLI', () => {
  it('prints help and lists redacted active environments', async () => {
    const { config, home } = await fixture();
    const cli = harness(home);
    expect(await cli.run(['--help'])).toBe(0);
    expect(cli.out).toHaveBeenCalledWith(`${LINEAR_CODE_USAGE}\n`);
    const listed = await cli.run(['list', '--config', config, '--json']);
    expect({ code: listed, stderr: cli.err.mock.calls.flatMap(([message]) => [message]).join('') }).toEqual({ code: 0, stderr: '' });
    const result = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { activeOnly: boolean; environments: Array<{ id: string; prepareEnv?: unknown; testExecuted?: unknown }> };
    expect(result.activeOnly).toBe(true);
    expect(result.environments[0]!.id).toBe('eng-service');
    expect(result.environments[0]!.prepareEnv).toBeUndefined();
  });


  it('gives explicit config precedence and rejects duplicate scalar or run-only list options', async () => {
    const { config, home, worktrees } = await fixture({ test: [process.execPath, '-e', 'process.exit(0)'] });
    const envConfig = path.join(home, 'environment-default.json');
    const defaultConfig = JSON.parse(await readFile(config, 'utf8')) as { environments: Array<{ id: string }> };
    defaultConfig.environments[0]!.id = 'environment-default';
    await writeFile(envConfig, JSON.stringify(defaultConfig));
    const cli = harness(home);
    expect(await cli.run(['--json', '--config', config, 'list'])).toBe(0);
    let result = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { environments: Array<{ id: string }> };
    expect(result.environments[0]!.id).toBe('eng-service');

    const withEnvironmentDefault = createLinearCodeSubcommand({
      homeDir: home, env: { PATH: process.env.PATH, LINEAR_CODE_CONFIG: envConfig },
      stdout: cli.out, stderr: cli.err, agent: cli.agent,
    });
    expect(await withEnvironmentDefault.run(['list', '--json'])).toBe(0);
    result = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { environments: Array<{ id: string }> };
    expect(result.environments[0]!.id).toBe('environment-default');
    expect(await withEnvironmentDefault.run(['--config', config, 'list', '--json'])).toBe(0);
    result = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { environments: Array<{ id: string }> };
    expect(result.environments[0]!.id).toBe('eng-service');
    expect(await withEnvironmentDefault.run([`--config=${config}`, 'list', '--json'])).toBe(0);
    result = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { environments: Array<{ id: string }> };
    expect(result.environments[0]!.id).toBe('eng-service');
    for (const args of [
      ['--config', envConfig, '--config', config, 'list'],
      ['test', '--config', envConfig, '--config', config, '--session-id', 'unused'],
      ['--config', config, '--config=' + envConfig, 'list'],
    ]) {
      cli.err.mockClear();
      expect(await withEnvironmentDefault.run(args)).toBe(2);
      expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('may only be supplied once');
    }
    for (const args of [
      ['list', '--config', '/missing.json', '--timeout-ms=bad'],
      ['--timeout-ms=bad', '--config', '/missing.json', 'list'],
      ['list', '--config', '/missing.json', '--model=claude'],
      ['--model=claude', '--config', '/missing.json', 'list'],
      ['--issue=ENG-42', '--config', '/missing.json', 'list'],
    ]) {
      cli.err.mockClear();
      expect(await withEnvironmentDefault.run(args)).toBe(2);
      expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('list accepts only');
    }
    cli.err.mockClear();
    expect(await cli.run(['list', '--config', '/missing.json'])).toBe(2);
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('Cannot read Linear coding environments');
    expect(cli.agent).not.toHaveBeenCalled();

    cli.err.mockClear();
    expect(await cli.run(['implement', '--config', '/missing.json', '--model', 'claude',
      '--timeout-ms', String(LINEAR_CODE_MAX_TIMEOUT_MS + 1), 'task'])).toBe(2);
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain(String(LINEAR_CODE_MAX_TIMEOUT_MS));
    expect(cli.agent).not.toHaveBeenCalled();

    cli.err.mockClear();
    expect(await cli.run(['test', '--config', config, '--worktree-root', worktrees,
      '--timeout-ms', String(LINEAR_CODE_MAX_TIMEOUT_MS + 1), '--json'])).toBe(2);
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain(String(LINEAR_CODE_MAX_TIMEOUT_MS));
    expect(cli.agent).not.toHaveBeenCalled();
  }, 15_000);

  it('runs internal implement and real test, then resumes investigate without rerunning setup', async () => {
    const { config, home, worktrees } = await fixture({ test: [process.execPath, '-e', 'console.log("real tests pass"); if (process.cwd().endsWith("repo")) process.exit(1)'] });
    const cli = harness(home);
    const implement = await cli.run(['implement', '--config', config, '--issue', 'eng-42', '--title', 'Test issue', '--session-id', 'session', '--worktree-root', worktrees, 'Implement; $(not shell)', '--json']);
    expect(implement).toBe(0);
    expect(cli.err).not.toHaveBeenCalled();
    const implemented = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { workspace: string; sessionId: string; testExecuted: boolean; steps: Array<{ phase: string }> };
    expect(implemented.workspace).toBe(path.join(worktrees, 'session'));
    expect(implemented.testExecuted).toBe(true);
    expect(implemented.steps.map(step => step.phase)).toEqual(['prepare', 'implement', 'test']);
    expect(cli.agent.mock.calls[0]![0].argv[1]).toContain('ENG-42');
    expect(cli.agent.mock.calls[0]![0].argv[1]).toContain('Implement; $(not shell)');
    expect(cli.agent.mock.calls[0]![0].cwd).toBe(implemented.workspace);
    const investigate = await cli.run(['investigate', '--config', config, '--issue', 'ENG-42', '--session-id', 'session', '--worktree-root', worktrees, 'Where is selection done?', '--json']);
    expect(investigate).toBe(0);
    expect(JSON.parse(cli.out.mock.calls.at(-1)![0])).toMatchObject({ workspace: implemented.workspace, testExecuted: false, steps: [{ phase: 'investigate', exitCode: 0 }] });
    const tested = await cli.run(['test', '--config', config, '--issue', 'ENG-42', '--session-id', 'session', '--worktree-root', worktrees, '--json']);
    expect(tested).toBe(0);
    expect(JSON.parse(cli.out.mock.calls.at(-1)![0])).toMatchObject({ testExecuted: true, steps: [{ phase: 'test', exitCode: 0 }] });
    expect(cli.agent).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('reprepares only a named session and resumes it without an issue when several environments exist', async () => {
    const { config, home, worktrees } = await fixture();
    const { repo: otherRepository } = await fixture();
    const cli = harness(home);
    const original = JSON.parse(await readFile(config, 'utf8')) as { environments: Record<string, unknown>[] };
    original.environments.push({ id: 'other', repository: otherRepository, issues: ['OPS'] });
    await writeFile(config, JSON.stringify(original));
    expect(await cli.run(['implement', '--config', config, '--session-id', 'eng-42', '--worktree-root', worktrees, 'Do work', '--json'])).toBe(2);
    expect(await cli.run(['implement', '--config', config, '--issue', 'ENG-42', '--session-id', 'eng-42', '--worktree-root', worktrees, 'Do work', '--json'])).toBe(0);
    expect(await cli.run(['investigate', '--config', config, '--session-id', 'eng-42', '--worktree-root', worktrees, '--reprepare', 'Keep working', '--json'])).toBe(0);
    const output = JSON.parse(cli.out.mock.calls.at(-1)![0]) as { steps: Array<{ phase: string }> };
    expect(output.steps.map(step => step.phase)).toEqual(['prepare', 'investigate']);
    expect(cli.agent).toHaveBeenCalledTimes(2);
    expect(cli.agent.mock.calls[1]![0].argv[1]).toContain('ENG-42');
    expect(cli.agent.mock.calls[1]![0].argv[1]).toContain('Keep working');
    expect(await cli.run(['test', '--session-id', 'eng-42', '--reprepare', '--config', '/missing'])).toBe(2);
    const beforeInit = harness(home);
    expect(await beforeInit.run(['test', '--config', config, '--session-id', 'not-created', '--worktree-root', worktrees, '--reprepare', '--json'])).toBe(2);
    expect(beforeInit.err).toHaveBeenCalledWith(expect.stringContaining('--reprepare requires an existing session'));
    expect(beforeInit.agent).not.toHaveBeenCalled();
    expect(beforeInit.out).not.toHaveBeenCalled();
  }, 15_000);

  it('returns 3 for real test failures and does not claim success', async () => {
    const { config, home, worktrees } = await fixture({ implement: [process.execPath, '-e', 'console.log("implementation completed")'], test: [process.execPath, '-e', 'console.error("failed assertion");process.exit(7)'] });
    const cli = harness(home);
    expect(await cli.run(['test', '--config', config, '--issue', 'ENG-42', '--session-id', 'session', '--worktree-root', worktrees])).toBe(3);
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('failed assertion');
    expect(cli.out).not.toHaveBeenCalled();
    expect(cli.agent).not.toHaveBeenCalled();
  }, 15_000);

  it('reports successful internal implement without claiming a missing test ran', async () => {
    const { config, home, worktrees } = await fixture();
    const cli = harness(home);
    expect(await cli.run(['implement', '--config', config, '--issue', 'ENG-42', '--session-id', 'session', '--worktree-root', worktrees, 'Do work'])).toBe(0);
    expect(cli.out.mock.calls.flatMap(([message]) => [message]).join('')).toContain('Tests: not executed');
    expect(cli.agent).toHaveBeenCalledOnce();
  }, 15_000);

  it('rejects invalid arguments before allocation and yields JSON-free usage on stderr', async () => {
    const cli = harness('/unused');
    expect(await cli.run(['deploy'])).toBe(2);
    expect(await cli.run(['test', '--unknown'])).toBe(2);
    expect(await cli.run(['test', '--modle=kimi'])).toBe(2);
    expect(await cli.run(['test', '--output-format=json'])).toBe(2);
    expect(await cli.run(['implement', '-m', 'claude', 'task'])).toBe(2);
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('Ambiguous model');
    expect(await cli.run(['implement', '--config', '/missing', '--session-id', '/unsafe', 'task'])).toBe(2);
    expect(cli.out).not.toHaveBeenCalled();
    expect(cli.err.mock.calls.flatMap(([message]) => [message]).join('')).toContain('Usage: dirgha linear-code');
  });

  it('resolves explicit model flags through the ordinary resolver without a provider', async () => {
    expect(await resolveLinearCodeModel('kimi')).toBe('moonshotai/kimi-k2.6');
    expect(await resolveLinearCodeModel('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    await expect(resolveLinearCodeModel('claude')).rejects.toThrow(/Ambiguous model/);
    expect(normalizeLinearCodeArgv(['-i', 'ENG-42', '-e=checkout', '-s', 'session', '-m', 'kimi', '--', '-i']))
      .toEqual(['--issue', 'ENG-42', '--environment=checkout', '--session-id', 'session', '-m', 'kimi', '--', '-i']);
    const { config, home, worktrees } = await fixture();
    const cli = harness(home);
    expect(await cli.run(['-i', 'ENG-42', '--config', config, '-s', 'short-model', '--worktree-root', worktrees, '-m', 'kimi', 'implement', 'Do work'])).toBe(0);
    expect(cli.agent).toHaveBeenCalledOnce();
    expect(await cli.run(['implement', '--config', config, '--issue', 'ENG-42', '--session-id', 'two-models', '--worktree-root', worktrees, '-m', 'kimi', '--model', 'sonnet', 'Do work'])).toBe(2);
  }, 15_000);

  it('uses the real headless engine cwd/policy and a unique session for investigate and implement', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dirgha-linear-code-agent-')));
    const run = vi.fn(async (options: HeadlessRunOptions) => {
      options.stdout?.(JSON.stringify({ text: 'mock investigation' }));
      return 0;
    });
    const loadConfig = async () => ({ model: 'model', permissions: { rules: ['from-config'] } }) as unknown as DirghaConfig;
    const agent = createInternalLinearCodeAgent(undefined, 4, true, {
      loadConfig, runHeadless: run, resolveModelAlias: (model: string) => model,
    });
    await agent({ phase: 'investigate', argv: ['dirgha-internal-agent', 'Investigate'], sessionId: 'session', cwd: root, env: {}, timeoutMs: 1000 });
    await agent({ phase: 'implement', argv: ['dirgha-internal-agent', 'Implement'], sessionId: 'session', cwd: root, env: {}, timeoutMs: 1000 });
    expect(run.mock.calls.map(([options]) => options)).toMatchObject([
      { cwd: root, prompt: 'Investigate', mode: 'plan', config: { model: 'model', permissions: { rules: ['from-config'] } }, providerTimeoutMs: 1000, maxTurns: 4, sessionId: expect.stringMatching(/^linear-code-/), mcp: true },
      { cwd: root, prompt: 'Implement', mode: 'act', sessionId: expect.stringMatching(/^linear-code-/) },
    ]);
    expect(run.mock.calls[0]![0].sessionId).not.toBe(run.mock.calls[1]![0].sessionId);
    const explicit = createInternalLinearCodeAgent('resolved/model', undefined, false, {
      loadConfig, runHeadless: run, resolveModelAlias: (model: string) => model,
    });
    await explicit({ phase: 'implement', argv: ['dirgha-internal-agent', 'Implement'], cwd: root, env: {}, timeoutMs: 1000 });
    expect(run.mock.calls[2]![0].model).toBe('resolved/model');
    await expect(agent({ phase: 'test', argv: ['test'], cwd: root, env: {}, timeoutMs: 10 })).rejects.toThrow(/only investigate or implement/);
  });

  it('external executor enforces a child timeout, returns exact command failure, and never invokes a shell', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dirgha-linear-code-timeout-')));
    await expect(runLinearCodeArgv({ phase: 'test', argv: [process.execPath, '-e', 'setTimeout(() => {}, 1200)'], cwd: root, env: { PATH: process.env.PATH }, timeoutMs: 50 })).rejects.toMatchObject({ name: 'LinearCodeCommandError', phase: 'test', workspace: root, message: expect.stringContaining('timed out after 50ms') });
    const result = await runLinearCodeArgv({ phase: 'test', argv: [process.execPath, '-e', 'process.stdout.write(process.argv[1]); if(process.env.MISSING) process.exit(1)', ';echo SHOULD_NOT_RUN'], cwd: root, env: { PATH: process.env.PATH }, timeoutMs: 1000 });
    expect(result.stdout).toBe(';echo SHOULD_NOT_RUN');
    await expect(runLinearCodeArgv({ phase: 'test', argv: [process.execPath, '-e', 'process.stdout.write("x".repeat(1024 * 1024 + 1))'], cwd: root, env: { PATH: process.env.PATH }, timeoutMs: 2000 })).rejects.toThrow(/output limit/);
  });
  it('translates Windows npm to Node and rejects other batch files without a shell', () => {
    expect(linearCodeLaunch(['npm', 'test', '--', 'a;b'], 'win32', 'C:\\Program Files\\nodejs\\node.exe')).toEqual({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'test', '--', 'a;b'],
    });
    expect(linearCodeLaunch(['npm.cmd', 'test'], 'win32', 'C:\\nodejs\\node.exe')).toEqual({ executable: 'C:\\nodejs\\node.exe', args: ['C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'test'] });
    expect(linearCodeLaunch(['npm', 'test'], 'linux')).toEqual({ executable: 'npm', args: ['test'] });
    for (const command of ['pnpm.cmd', 'yarn.bat']) {
      expect(() => linearCodeLaunch([command, 'test'], 'win32')).toThrow(/Invoke its executable or JavaScript entrypoint/);
    }
  });

  it('kills the process tree after a command timeout', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dirgha-linear-code-process-group-')));
    const script = 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require(\\"node:fs\\").writeFileSync(\\"grandchild.txt\\", \\"late\\"), 500)"]); setTimeout(() => {}, 5000)';
    await expect(runLinearCodeArgv({ phase: 'test', argv: [process.execPath, '-e', script], cwd: root, env: { PATH: process.env.PATH }, timeoutMs: 100 })).rejects.toMatchObject({ name: 'LinearCodeCommandError', phase: 'test' });
    await new Promise(resolve => setTimeout(resolve, 1600));
    await expect(readFile(path.join(root, 'grandchild.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }, 10_000);
});
