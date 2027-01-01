/**
 * `dirgha linear-code` — local per-repository coding environments.
 *
 * This is not a remote environment controller or a hosted security sandbox.
 * Licensed under the Apache License, Version 2.0.
 */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import type { Subcommand } from './index.js';
import {
  LINEAR_CODE_MODES, LinearCodeCommandError, LinearCodeError, LINEAR_CODE_MAX_TIMEOUT_MS,
  allocateLinearCodeSession, listLinearCodeEnvironments,
  loadLinearCodeConfiguration, loadLinearCodeSessionState, runLinearCodeArgv, runLinearCodeSession,
  selectLinearCodeEnvironment,
  validateLinearCodeSessionId, withLinearCodeSessionLock,
  type LinearCodeCommandInput, type LinearCodeCommandOutput,
  type LinearCodeCommandRunner, type LinearCodeInput, type LinearCodeMode,
  type LinearCodeRunOptions,
} from '../../integrations/linear-code.js';

import { normalizeLinearCodeArgv, parseLinearCodeFlags, repeatedLinearCodeOption } from '../linear-code-options.js';

export { normalizeLinearCodeArgv } from '../linear-code-options.js';

export const LINEAR_CODE_USAGE = [
  'Usage: dirgha linear-code <investigate|implement|test|list> [options]',
  '',
  'Run a coding issue in a per-repository detached git worktree. Preparation',
  'runs once for each new session; all later phases reuse the same workspace.',
  'Implement runs a separately configured test command, when present.',
  '',
  '  list                                    Print configured environments',
  '  investigate <prompt>                    Read-only Dirgha agent investigation',
  '  implement <prompt>                      Modify code with the Dirgha agent, then test',
  '  test                                    Run the configured test command',
  '',
  'Options:',
  '  --config <file>       Environment JSON (default ~/.dirgha/linear-code.json)',
  '  --issue <identifier>  Linear issue key such as ENG-123; selects a repository prefix',
  '  --title <text>        Optional issue heading passed to the coding command',
  '  --environment <id>    Explicit environment instead of prefix selection',
  '  --session-id <id>     Reuse/resume this session (default: generated UUID)',
  '  --worktree-root <dir> Parent for retained worktrees',
  '  --reprepare           Run preparation again for a named existing session',
  '  --timeout-ms <ms>     External command and provider request timeout',
  '  -m, --model <id>      Model for internal investigate/implement agent',
  '  --max-turns <n>       Maximum agent turns (a positive integer)',
  '  --mcp                 Opt in to configured MCP servers for the internal agent',
  '  --json                One JSON result document on stdout',
  '  --help                Show this help',
  '',
  'Exit codes: 0 success; 2 invalid arguments or selection; 3 failed setup/agent/test.',
  'Worktrees are preserved. No commit, PR, or Linear-hosted environment is created.',
].join('\n');

export interface LinearCodeCliDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Tests inject an agent; this factory never creates a provider itself. */
  agent?: LinearCodeCommandRunner;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

type Flags = Record<string, string | boolean>;
function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw new LinearCodeError(`--${name} requires a value.`);
  return value;
}
function positiveInteger(flags: Flags, name: string, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
  const value = stringFlag(flags, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new LinearCodeError(`--${name} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}
const enabled = (value: string | boolean | undefined): boolean => value === true || value === 'true';
const LINEAR_CODE_FLAGS = new Set([
  'config', 'issue', 'title', 'environment', 'session-id', 'worktree-root',
  'reprepare', 'timeout-ms', 'model', 'm', 'max-turns', 'mcp', 'json', 'help', 'h',
]);
const LINEAR_CODE_LIST_FLAGS = new Set(['config', 'json', 'help', 'h']);

/** Resolve explicit model values before allocation so ambiguity is a usage error. */
export async function resolveLinearCodeModel(model: string | undefined): Promise<string | undefined> {
  if (model === undefined) return undefined;
  const { resolveModelFlag } = await import('../model-flag.js');
  const resolved = resolveModelFlag(model);
  if (resolved.error) throw new LinearCodeError(resolved.error);
  return resolved.model;
}

/** Explicit engine seam: tests do not load providers or rewrite module registries. */
export interface LinearCodeAgentEngine {
  loadConfig: typeof import('../config.js').loadConfig;
  runHeadless: typeof import('../headless-run.js').runHeadless;
  resolveModelAlias: (model: string) => string;
}

/** Use the same headless engine and permission policy as the ordinary CLI. */
export function createInternalLinearCodeAgent(model?: string, maxTurns?: number, mcp = false, injected?: LinearCodeAgentEngine): LinearCodeCommandRunner {
  return async (command: LinearCodeCommandInput): Promise<LinearCodeCommandOutput> => {
    if (command.phase !== 'investigate' && command.phase !== 'implement') {
      throw new Error('The internal Dirgha adapter accepts only investigate or implement.');
    }
    const prompt = command.argv[1];
    if (command.argv[0] !== 'dirgha-internal-agent' || !prompt) throw new Error('Invalid internal Dirgha adapter input.');
    let engine: LinearCodeAgentEngine;
    if (injected) engine = injected;
    else {
      const [configModule, headlessModule, prices] = await Promise.all([
        import('../config.js'), import('../headless-run.js'), import('../../intelligence/prices.js'),
      ]);
      engine = {
        loadConfig: configModule.loadConfig,
        runHeadless: headlessModule.runHeadless,
        resolveModelAlias: prices.resolveModelAlias,
      };
    }
    const config = { ...await engine.loadConfig(command.cwd) };
    let out = '';
    let err = '';
    const exit = await engine.runHeadless({
      providerTimeoutMs: command.timeoutMs,
      prompt, cwd: command.cwd, config, model: model ?? engine.resolveModelAlias(config.model),
      mode: command.phase === 'investigate' ? 'plan' : 'act',
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      mcp,
      // Each run is independent. Only the retained workspace is shared across invocations.
      sessionId: `linear-code-${randomUUID()}`,
      outputFormat: 'json',
      stdout: chunk => { out += chunk; },
      stderr: chunk => { err += `${chunk}\n`; },
    });
    if (exit !== 0) {
      throw new LinearCodeCommandError(`Dirgha agent exited ${exit}: ${err || out.slice(-16000)}`, command.phase, exit, command.cwd);
    }
    try {
      const result = JSON.parse(out) as { text?: string };
      return { stdout: result.text ?? out, stderr: err };
    } catch { return { stdout: out, stderr: err }; }
  };
}

export function createLinearCodeSubcommand(deps: LinearCodeCliDeps = {}): Subcommand {
  return {
    name: 'linear-code',
    description: 'Investigate, implement and test in per-repository coding environments',
    async run(argv: string[]): Promise<number> {
      const out = deps.stdout ?? ((text: string) => stdout.write(text));
      const err = deps.stderr ?? ((text: string) => stderr.write(text));
      const normalized = normalizeLinearCodeArgv(argv);
      const { flags, positionals } = parseLinearCodeFlags(normalized);
      const fail = (message: string, usage: boolean): number => {
        err(`${message}\n`);
        if (usage) err(`${LINEAR_CODE_USAGE}\n`);
        return usage ? 2 : 3;
      };
      try {
        if (flags.help || flags.h) { out(`${LINEAR_CODE_USAGE}\n`); return 0; }
        if (positionals[0] === 'help') { out(`${LINEAR_CODE_USAGE}\n`); return 0; }
        const repeated = repeatedLinearCodeOption(normalized);
        if (repeated) return fail(`--${repeated} may only be supplied once.`, true);
        const unsupported = Object.keys(flags).filter(name => !LINEAR_CODE_FLAGS.has(name));
        if (unsupported.length) {
          return fail(`Unknown option(s): ${unsupported.map(name => `${name.length === 1 ? '-' : '--'}${name}`).join(', ')}`, true);
        }
        if (flags.m !== undefined) {
          if (flags.model !== undefined) return fail('Use only one of -m and --model.', true);
          flags.model = flags.m;
        }
        const action = positionals[0];
        const mode = action as LinearCodeMode | undefined;
        if (action === 'list') {
          if (positionals.length > 1) return fail('list does not accept a prompt.', true);
          const runOnly = Object.keys(flags).filter(name => !LINEAR_CODE_LIST_FLAGS.has(name));
          if (runOnly.length) {
            return fail(`list accepts only --config, --json and --help; run-only option(s): ${runOnly.join(', ')}.`, true);
          }
        } else if (!(LINEAR_CODE_MODES as readonly string[]).includes(action ?? '')) {
          return fail('Expected investigate, implement, test, or list.', true);
        }

        // Validate every run-only option before model selection, config loading,
        // session allocation or adapter creation. list handles neither timeouts
        // nor provider/model options and follows the same rule in either order.
        const timeoutMs = mode === undefined || action === 'list' ? undefined
          : positiveInteger(flags, 'timeout-ms', LINEAR_CODE_MAX_TIMEOUT_MS);
        const maxTurns = mode === undefined || action === 'list' ? undefined : positiveInteger(flags, 'max-turns');
        const sessionId = stringFlag(flags, 'session-id');
        if (sessionId) validateLinearCodeSessionId(sessionId);
        const homeDir = deps.homeDir ?? homedir();
        const model = mode === undefined || mode === 'test' || action === 'list'
          ? undefined : await resolveLinearCodeModel(stringFlag(flags, 'model'));
        const configFile = resolve(stringFlag(flags, 'config') ?? deps.env?.LINEAR_CODE_CONFIG ??
          process.env.LINEAR_CODE_CONFIG ?? resolve(homeDir, '.dirgha', 'linear-code.json'));
        const config = await loadLinearCodeConfiguration(configFile);
        if (action === 'list') {
          const environments = listLinearCodeEnvironments(config).map(({ id, repository, issues, commands }) => ({ id, repository, issues, commands }));
          if (enabled(flags.json)) out(`${JSON.stringify({ environments, activeOnly: true })}\n`);
          else for (const environment of environments) out(`${environment.id}  ${environment.repository}  ${environment.issues?.join(',')}\n`);
          return 0;
        }
        const prompt = positionals.slice(1).join(' ').trim();
        if (mode !== 'test' && !prompt) return fail(`${mode} requires a prompt.`, true);
        if (enabled(flags.reprepare) && !sessionId) {
          return fail('--reprepare requires --session-id; never reprepare a guessed id.', true);
        }
        if (enabled(flags.mcp) && mode !== 'investigate' && mode !== 'implement') {
          return fail('--mcp applies only to investigate or implement.', true);
        }
        const issue = stringFlag(flags, 'issue');
        const input: LinearCodeInput = {
          action: 'created', mode, sessionId: sessionId ?? randomUUID(), prompt,
          ...(issue !== undefined ? { issue: { identifier: issue, title: stringFlag(flags, 'title') ?? issue } } : {}),
        };
        const worktreeRoot = stringFlag(flags, 'worktree-root');
        const environmentId = stringFlag(flags, 'environment');
        const reprepare = enabled(flags.reprepare);
        const options: LinearCodeRunOptions = {
          ...(deps.env ? { env: deps.env } : {}),
          ...(deps.homeDir ? { homeDir } : {}),
          ...(worktreeRoot ? { worktreeRoot: resolve(worktreeRoot) } : {}),
          ...(environmentId ? { environmentId } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          runCommand: runLinearCodeArgv,
          agent: deps.agent ?? createInternalLinearCodeAgent(model, maxTurns, enabled(flags.mcp)),
        };
        // An explicitly named reprepare must retain its missing-session error
        // even when an absent state cannot select among several repositories.
        // This read-only preflight also avoids creating a lock root on failure.
        if (reprepare && !(await loadLinearCodeSessionState(config, input, options))) {
          return fail(`--reprepare requires an existing session (${input.sessionId}); none was created.`, true);
        }
        // Always return the callback result: a validation return must still
        // pass through the lock's finally and release it for subsequent runs.
        return await withLinearCodeSessionLock(config, input, options, async (): Promise<number> => {
          if (reprepare && !(await loadLinearCodeSessionState(config, input, options))) {
            return fail(`--reprepare requires an existing session (${input.sessionId}); none was created.`, true);
          }
          if (mode === 'test') {
            const previous = await loadLinearCodeSessionState(config, input, options);
            const environment = previous
              ? selectLinearCodeEnvironment(config, input.issue, previous.environmentId)
              : selectLinearCodeEnvironment(config, input.issue, environmentId);
            if (!environment.commands.test) {
              return fail('This environment has no test command; no test was executed.', true);
            }
          }
          const allocation = await allocateLinearCodeSession(config, input, options);
          if (reprepare) allocation.prepared = false;
          const result = await runLinearCodeSession(config, allocation, input, options);
          if (enabled(flags.json)) out(`${JSON.stringify({ ...result, sessionId: input.sessionId, local: true })}\n`);
          else {
            out(`Environment: ${result.environmentId}\nRepository: ${result.repository}\nBase commit: ${result.baseCommit}\nWorkspace: ${result.workspace}\nSession: ${input.sessionId}\n${mode}: succeeded\n`);
            out(`Tests: ${result.testExecuted ? 'executed and passed' : 'not executed'}\n`);
            if (!result.testExecuted && mode === 'implement') out('No test command is configured; this is not a claimed test pass.\n');
            for (const step of result.steps) out(`${step.phase}: ${step.executable} exit ${step.exitCode}\n${step.stdoutTail}${step.stderrTail}`);
          }
          return 0;
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(message, error instanceof LinearCodeError && !(error instanceof LinearCodeCommandError));
      }
    },
  };
}

export const linearCodeSubcommand: Subcommand = createLinearCodeSubcommand();
