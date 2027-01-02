/**
 * Repository-specific coding environments for Linear agent sessions.
 *
 * Profiles bind one active environment to one existing local git repository.
 * Each session receives a persistent detached worktree; preparation, the
 * requested coding command and (when configured) its separate test command
 * run there without a shell. Setup-only credentials are explicitly sourced
 * from the receiver's environment and are not serialized into metadata.
 * External child variables are filtered; internal agent process/provider
 * configuration is a separate boundary documented with the command.
 *
 * This is a local runner, not a hosted sandbox: repository isolation is a git
 * worktree, not an OS security boundary. Worktrees are intentionally retained
 * so an implementation is never discarded at the end of a webhook.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative as pathRelative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { stderr } from 'node:process';
import { safeEnvironment } from '../utils/env.js';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 1024 * 1024;
const OUTPUT_TAIL_CHARS = 16_000;
const TERMINATION_GRACE_MS = 1_000;
const COMMIT_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
// Keep configured runs bounded to one day, safely below Node's timer limit.
export const LINEAR_CODE_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const INHERITED_INJECTION_CONTROL = /^(?:GIT(?:_.*)?|NODE_(?:OPTIONS|PATH|REPL_HISTORY|EXTRA_CA_CERTS)|PYTHON(?:PATH|HOME|STARTUP)|RUBY(?:OPT|LIB)|PERL(?:5)?(?:OPT|LIB)|BASH_ENV|ENV|ZDOTDIR|LD_.*|DYLD_.*|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS)$/i;
const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PREFIX = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const LINEAR_CODE_MODES = ['investigate', 'implement', 'test'] as const;
export type LinearCodeMode = (typeof LINEAR_CODE_MODES)[number];
export type LinearCodeArgv = readonly string[];

/** JSON-compatible, local configuration for one repository. */
export interface LinearCodeEnvironmentDefinition {
  /** Stable, filesystem-safe id; unique within the configuration. */
  id: string;
  /** An existing local repository, relative to the configuration file or absolute. */
  repository: string;
  /** Linear issue key prefixes, case-insensitive: ENG resolves ENG-123. */
  issues?: readonly string[];
  /** Commit-ish resolved to a full commit at session creation (default HEAD). */
  ref?: string;
  /** Inactive profiles cannot be selected automatically or explicitly. */
  archived?: boolean;
  /** Non-secret variables shared by preparation, coding and test commands. */
  env?: Readonly<Record<string, string>>;
  /** Names of receiver variables available only to preparation commands. */
  prepareEnv?: readonly string[];
  /** Zero or more argv arrays, executed sequentially before every new session. */
  prepare?: readonly LinearCodeArgv[];
  /** Optional repository-specific instructions exposed as {{guidance}}. */
  guidance?: string;
  commands: {
    investigate?: LinearCodeArgv;
    implement?: LinearCodeArgv;
    /** Also runs after implement. No test is claimed if this is absent. */
    test?: LinearCodeArgv;
  };
}

export interface LinearCodeConfiguration {
  version: 1;
  environments: LinearCodeEnvironmentDefinition[];
}

/** The normalized command supplied to {@link LinearCodeCommandRunner}. */
export interface LinearCodeCommandInput {
  phase: 'prepare' | 'investigate' | 'implement' | 'test';
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** Persistent agent session identifier, distinct from a command display name. */
  sessionId?: string;
  timeoutMs: number;
}

export interface LinearCodeCommandOutput {
  stdout: string;
  stderr: string;
}

export type LinearCodeCommandRunner = (
  input: LinearCodeCommandInput,
) => Promise<LinearCodeCommandOutput>;

export interface LinearCodeStep {
  phase: LinearCodeCommandInput['phase'];
  executable: string;
  exitCode: 0;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
}

export interface LinearCodeExecution {
  environmentId: string;
  repository: string;
  workspace: string;
  baseCommit: string;
  /** Immutable issue identity; retained for issue-less resumes and placeholders. */
  issue?: { id?: string; identifier?: string; title?: string };
  mode: LinearCodeMode;
  /** Latest lifecycle status; preserved alongside bounded successful command logs. */
  status: 'ready' | 'running' | 'completed' | 'failed';
  /** Bounded failure summary; never a serialized environment. */
  lastError?: { phase: LinearCodeCommandInput['phase']; message: string; exitCode: number | null };
  /** True the first time preparation completes; false for a resumed session. */
  prepared: boolean;
  steps: LinearCodeStep[];
  /** A separate test command ran and exited zero; never inferred from model output. */
  testExecuted: boolean;
}

export interface LinearCodeInput {
  sessionId: string;
  action: 'created' | 'prompted';
  issue?: { id?: string; identifier?: string; title?: string };
  /** Explicit action selected by a resume or the CLI. Follow-ups default to investigate. */
  mode?: LinearCodeMode;
  prompt: string;
  guidance?: string;
}

export interface LinearCodeRunOptions {
  /** Explicit selection for local CLI use; webhook issue prefixes take precedence otherwise. */
  environmentId?: string;
  /** Where persistent per-session worktrees and metadata are kept. */
  worktreeRoot?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  timeoutMs?: number;
  /** Internal Dirgha agent; used for investigate/implement when no argv is configured. */
  agent?: LinearCodeCommandRunner;
  /** Allocation metadata; defaults to `<worktreeRoot>/<sessionId>.json`. */
  stateFile?: string;
  /** Test clock; affects measurements only, not timestamps in issue prompts. */
  now?: () => number;
  /** Real argv executor. Setup and tests never use the agent adapter. */
  runCommand?: LinearCodeCommandRunner;
}

export class LinearCodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinearCodeError';
  }
}

export class LinearCodeCommandError extends LinearCodeError {
  constructor(
    message: string,
    readonly phase: LinearCodeCommandInput['phase'],
    readonly exitCode: number | null,
    readonly workspace: string,
  ) {
    super(message);
    this.name = 'LinearCodeCommandError';
  }
}

export function validateLinearCodeTimeout(timeoutMs: number): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > LINEAR_CODE_MAX_TIMEOUT_MS) {
    throw new LinearCodeError(`Command timeout must be a positive safe integer no greater than ${LINEAR_CODE_MAX_TIMEOUT_MS}ms.`);
  }
  return timeoutMs;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LinearCodeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function argvOf(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new LinearCodeError(`${label} must be a non-empty argv array.`);
  }
  return value.map((entry, index) => text(entry, `${label}[${index}]`));
}

/** Validate untrusted configuration without reading environment variables. */
export function parseLinearCodeConfiguration(value: unknown, configDir = process.cwd()): LinearCodeConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LinearCodeError('Linear coding environment configuration must be a JSON object.');
  }
  const candidate = value as { version?: unknown; environments?: unknown };
  if (candidate.version !== 1) {
    throw new LinearCodeError('Linear coding environment configuration requires "version": 1.');
  }
  if (!Array.isArray(candidate.environments)) {
    throw new LinearCodeError('Linear coding environment configuration requires an environments array.');
  }
  const ids = new Set<string>();
  const prefixes = new Map<string, string>();
  const repositories = new Map<string, string>();
  const prepareVariables = new Set<string>();
  const environments = candidate.environments.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new LinearCodeError(`environments[${index}] must be an object.`);
    }
    const entry = raw as Record<string, unknown>;
    const id = text(entry.id, `environments[${index}].id`);
    if (!ENVIRONMENT_NAME.test(id)) {
      throw new LinearCodeError(`Environment id ${JSON.stringify(id)} contains unsupported characters.`);
    }
    if (ids.has(id)) throw new LinearCodeError(`Duplicate environment id ${JSON.stringify(id)}.`);
    ids.add(id);
    const repositoryInput = text(entry.repository, `environments[${index}].repository`);
    const repository = resolve(configDir, repositoryInput);
    const repositoryKey = process.platform === 'win32' ? repository.toLowerCase() : repository;
    const previous = repositories.get(repositoryKey);
    if (previous !== undefined) {
      throw new LinearCodeError(`Repository ${repository} is already assigned to environment ${JSON.stringify(previous)}.`);
    }
    repositories.set(repositoryKey, id);
    if (entry.archived !== undefined && typeof entry.archived !== 'boolean') {
      throw new LinearCodeError(`Environment ${id} archived must be a boolean.`);
    }
    if (entry.issues !== undefined) {
      if (!Array.isArray(entry.issues) || entry.issues.length === 0) {
        throw new LinearCodeError(`Environment ${id} issues must be a non-empty prefix array.`);
      }
      for (const prefix of entry.issues) {
        const value = text(prefix, `Environment ${id} issue prefix`);
        const normalized = value.toUpperCase();
        if (!PREFIX.test(value)) throw new LinearCodeError(`Environment ${id} has an invalid issue prefix ${JSON.stringify(value)}.`);
        const owner = prefixes.get(normalized);
        if (owner !== undefined) throw new LinearCodeError(`Issue prefix ${normalized} is assigned to both ${owner} and ${id}.`);
        prefixes.set(normalized, id);
      }
    } else if (entry.archived !== true) {
      throw new LinearCodeError(`Environment ${id} needs an issues prefix array (or archived: true).`);
    }
    const env: Record<string, string> = {};
    if (entry.env !== undefined) {
      if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) {
        throw new LinearCodeError(`Environment ${id} env must be an object of ordinary variables.`);
      }
      for (const [key, value] of Object.entries(entry.env)) {
        if (!ENV_NAME.test(key)) throw new LinearCodeError(`Environment ${id} has an invalid variable name ${JSON.stringify(key)}.`);
        if (/(API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIALS?|PRIVATE_KEY)/i.test(key)) {
          throw new LinearCodeError(`Environment ${id} variable ${key} looks sensitive. Name it in prepareEnv instead of putting its value in the profile.`);
        }
        if (typeof value !== 'string') throw new LinearCodeError(`Environment ${id} variable ${key} must be a string.`);
        env[key] = value;
      }
    }
    if (entry.prepareEnv !== undefined) {
      if (!Array.isArray(entry.prepareEnv)) throw new LinearCodeError(`Environment ${id} prepareEnv must be an array of variable names.`);
      for (const key of entry.prepareEnv) {
        const value = text(key, `Environment ${id} prepareEnv entry`);
        if (prepareVariables.has(value)) throw new LinearCodeError(`Preparation variable ${JSON.stringify(value)} is used in more than one environment.`);
        prepareVariables.add(value);
        if (!ENV_NAME.test(value) || value in env || ['PATH', 'HOME', 'PWD'].includes(value)) {
          throw new LinearCodeError(`Environment ${id} has an invalid prepareEnv variable ${JSON.stringify(value)}.`);
        }
      }
      if (new Set(entry.prepareEnv).size !== entry.prepareEnv.length) {
        throw new LinearCodeError(`Environment ${id} prepareEnv contains a duplicate variable.`);
      }
    }
    if (entry.prepare !== undefined && !Array.isArray(entry.prepare)) {
      throw new LinearCodeError(`Environment ${id} prepare must be an array of argv arrays.`);
    }
    const prepare = (entry.prepare ?? []).map((command: unknown, commandIndex: number) =>
      argvOf(command, `Environment ${id} prepare[${commandIndex}]`),
    );
    if (entry.commands !== undefined && (!entry.commands || typeof entry.commands !== 'object' || Array.isArray(entry.commands))) {
      throw new LinearCodeError(`Environment ${id} commands must be an object.`);
    }
    const rawCommands = entry.commands && typeof entry.commands === 'object' && !Array.isArray(entry.commands)
      ? entry.commands as Record<string, unknown> : {};
    const commands = Object.fromEntries(
      LINEAR_CODE_MODES.filter((mode) => rawCommands[mode] !== undefined)
        .map((mode) => [mode, argvOf(rawCommands[mode], `Environment ${id} commands.${mode}`)]),
    );
    if (entry.guidance !== undefined && typeof entry.guidance !== 'string') {
      throw new LinearCodeError(`Environment ${id} guidance must be a string.`);
    }
    const definition: LinearCodeEnvironmentDefinition = {
      id,
      repository,
      ...(entry.issues !== undefined ? { issues: (entry.issues as string[]).map(prefix => prefix.toUpperCase()) } : {}),
      ...(entry.ref !== undefined ? { ref: text(entry.ref, `Environment ${id} ref`) } : {}),
      ...(entry.archived !== undefined ? { archived: entry.archived as boolean } : {}),
      ...(entry.env !== undefined ? { env } : {}),
      ...(entry.prepareEnv !== undefined ? { prepareEnv: [...entry.prepareEnv] as string[] } : {}),
      ...(prepare.length > 0 ? { prepare } : {}),
      ...(entry.guidance !== undefined ? { guidance: entry.guidance as string } : {}),
      commands: commands as { investigate?: string[]; implement?: string[]; test?: string[] },
    };
    return definition;
  });
  return { version: 1, environments };
}

export async function loadLinearCodeConfiguration(path: string): Promise<LinearCodeConfiguration> {
  const filename = resolve(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filename, 'utf8')) as unknown;
  } catch (error) {
    throw new LinearCodeError(`Cannot read Linear coding environments ${filename}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = parseLinearCodeConfiguration(parsed, dirname(filename));
  // Canonical paths prevent one repository from having two active symlink aliases.
  const canonical = new Map<string, string>();
  for (const environment of config.environments) {
    try {
      environment.repository = await realpath(environment.repository);
    } catch (error) {
      throw new LinearCodeError(`Cannot access repository for environment ${environment.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const key = process.platform === 'win32' ? environment.repository.toLowerCase() : environment.repository;
    const previous = canonical.get(key);
    if (previous !== undefined) throw new LinearCodeError(`Repository ${environment.repository} is already assigned to environment ${JSON.stringify(previous)}.`);
    canonical.set(key, environment.id);
  }
  return config;
}

export function listLinearCodeEnvironments(config: LinearCodeConfiguration, includeArchived = false): LinearCodeEnvironmentDefinition[] {
  return config.environments.filter(environment => includeArchived || environment.archived !== true);
}

/** Resolve an explicit environment or by the issue key prefix (excluding -123). */
export function selectLinearCodeEnvironment(config: LinearCodeConfiguration, issue?: { identifier?: string }, id?: string): LinearCodeEnvironmentDefinition {
  const active = listLinearCodeEnvironments(config);
  if (id !== undefined) {
    const environment = active.find(candidate => candidate.id === id);
    if (!environment) throw new LinearCodeError(`Environment ${JSON.stringify(id)} is not configured (archived environments cannot run).`);
    if (issue?.identifier !== undefined) {
      const selected = selectLinearCodeEnvironment(config, issue);
      if (selected.id !== environment.id) {
        throw new LinearCodeError(`Issue ${issue.identifier} selects ${selected.id}, not session environment ${environment.id}.`);
      }
    }
    return environment;
  }
  const identifier = issue?.identifier;
  if (identifier === undefined) {
    if (active.length === 1) return active[0]!;
    throw new LinearCodeError('Select an environment explicitly or provide a Linear issue identifier.');
  }
  const separator = identifier.lastIndexOf('-');
  const prefix = (separator > 0 ? identifier.slice(0, separator) : identifier).toUpperCase();
  const matches = active.filter(environment => environment.issues?.includes(prefix));
  if (matches.length !== 1) {
    throw new LinearCodeError(`Issue ${JSON.stringify(identifier)} matches ${matches.length} environments; assign exactly one repository prefix.`);
  }
  return matches[0]!;
}

export function buildLinearCodePrompt(input: LinearCodeInput, environment: LinearCodeEnvironmentDefinition): string {
  const guidance = input.guidance || environment.guidance;
  return [...(input.issue ? [input.issue.identifier, input.issue.title, ''] : []), input.prompt, guidance]
    .filter(part => part !== undefined).join('\n');
}

export function linearCodeArgv(template: readonly string[], prompt: string, issue?: LinearCodeInput['issue'], guidance?: string, appendPrompt = true): string[] {
  const replacements: Record<string, string> = {
    prompt, guidance: guidance ?? '',
    issue: issue?.identifier ?? '', title: issue?.title ?? '',
  };
  let usedPrompt = false;
  const argv = template.map(entry => entry.replace(/\{\{(prompt|guidance|issue|title)\}\}/g, (_match, key: string) => {
    if (key === 'prompt') usedPrompt = true;
    return replacements[key]!;
  }));
  if (appendPrompt && !usedPrompt) argv.push(prompt);
  return argv;
}

function externalEnvironment(environment: LinearCodeEnvironmentDefinition, inherited: NodeJS.ProcessEnv): Record<string, string> {
  // Inherited Git and interpreter/loader overrides can redirect operations or
  // execute code before a nominated child reaches its own validation logic.
  // A local operator may explicitly opt into one through the profile's env.
  const clean = Object.fromEntries(Object.entries(inherited)
    .filter(([name]) => !INHERITED_INJECTION_CONTROL.test(name)));
  return safeEnvironment({ ...clean, ...environment.env });
}

export function prepareEnvironment(environment: LinearCodeEnvironmentDefinition, inherited: NodeJS.ProcessEnv): Record<string, string> {
  const env = externalEnvironment(environment, inherited);
  for (const name of environment.prepareEnv ?? []) {
    if (inherited[name] !== undefined) env[name] = inherited[name]!;
  }
  env.LINEAR_CODE_PHASE = 'prepare';
  return env;
}

export function codingEnvironment(environment: LinearCodeEnvironmentDefinition, inherited: NodeJS.ProcessEnv): Record<string, string> {
  // Prepare-only variables, including inherited LINEAR_API_KEY and provider credentials,
  // never pass to code or test commands. Ordinary repository overrides are allowed.
  const env: Record<string, string> = externalEnvironment(environment, inherited);
  for (const name of environment.prepareEnv ?? []) delete env[name];
  return env;
}

export async function* commandsFor(
  environment: LinearCodeEnvironmentDefinition,
  phase: 'prepare' | LinearCodeMode,
  prompt: string,
  issue?: LinearCodeInput['issue'],
): AsyncGenerator<readonly string[]> {
  if (phase === 'prepare') {
    for (const command of environment.prepare ?? []) {
      yield linearCodeArgv(command, prompt, issue, environment.guidance, false);
    }
    return;
  }
  const template = environment.commands[phase];
  if (template) { yield linearCodeArgv(template, prompt, issue, environment.guidance, phase !== 'test'); return; }
  if (phase !== 'test') yield []; // Empty argv is the reserved internal Dirgha agent adapter.
}

export function validateLinearCodeSessionId(sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    throw new LinearCodeError('Linear Code session id must be a bounded alphanumeric identifier.');
  }
  return sessionId;
}

async function git(repository: string, args: string[]): Promise<string> {
  const env = { ...process.env };
  // A caller's shell (or a supervising agent) may already be operating in a
  // different Git worktree. Never let those variables select a repository or
  // index other than the explicitly configured, checked checkout.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'GIT' || /^GIT_/.test(name.toUpperCase())) {
      delete env[name];
    }
  }
  return (await execFileAsync('git', args, { cwd: repository, env })).stdout.trim();
}

function sessionRoot(options: LinearCodeRunOptions): string {
  return resolve(options.worktreeRoot ?? resolve(options.homeDir ?? homedir(), '.dirgha', 'linear-code', 'worktrees'));
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);
}

/** Canonicalize and validate the repository before any metadata or worktree write. */
async function canonicalRepositoryRoot(environment: LinearCodeEnvironmentDefinition): Promise<string> {
  let repository: string;
  try { repository = await realpath(environment.repository); }
  catch (error) { throw new LinearCodeError(`Cannot access repository for environment ${environment.id}: ${error instanceof Error ? error.message : String(error)}`); }
  const executableInput = await git(repository, ['rev-parse', '--show-toplevel']);
  const executable = await realpath(executableInput).catch(() => executableInput);
  if (!samePath(executable, repository)) {
    throw new LinearCodeError(`Environment ${environment.id} must name the repository root (canonical path: ${JSON.stringify(executable)}).`);
  }
  return repository;
}

/** Resolve a path through existing ancestors without creating missing directories. */
async function canonicalPathWithoutCreation(path: string): Promise<string> {
  const missing: string[] = [];
  let candidate = resolve(path);
  for (;;) {
    try {
      const existing = await realpath(candidate);
      return join(existing, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      missing.push(basename(candidate));
      candidate = parent;
    }
  }
}

/** Resolve storage paths once so aliases retain one canonical session address. */
async function canonicalSessionOptions(options: LinearCodeRunOptions): Promise<LinearCodeRunOptions> {
  const root = sessionRoot(options);
  try {
    const scoped: LinearCodeRunOptions = { ...options, worktreeRoot: await canonicalPathWithoutCreation(root) };
    if (options.stateFile !== undefined) {
      const filename = resolve(options.stateFile);
      scoped.stateFile = join(await canonicalPathWithoutCreation(dirname(filename)), basename(filename));
    }
    return scoped;
  } catch (error) {
    throw new LinearCodeError(`Cannot access Linear Code worktree root ${root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertSessionParentOutsideRepository(repository: string, parent: string): void {
  const relative = pathRelative(repository, parent);
  // A ..-prefixed entry such as ..cache is still inside the repository. Only
  // the complete parent path segment denotes an ancestor, never that prefix.
  if (relative === '' || (!isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${sep}`))) {
    throw new LinearCodeError('Session worktree parent must resolve outside the repository.');
  }
}

function normalizeIssue(issue: LinearCodeInput['issue'], label = 'Linear Code issue'): LinearCodeExecution['issue'] {
  if (issue === undefined) return undefined;
  if (!issue || typeof issue !== 'object' || Array.isArray(issue)) {
    throw new LinearCodeError(`${label} must be an object.`);
  }
  for (const [key, value] of Object.entries(issue)) {
    if (value !== undefined && typeof value !== 'string') {
      throw new LinearCodeError(`${label} ${key} must be a string.`);
    }
  }
  const id = issue.id?.trim();
  const identifier = issue.identifier?.trim().toUpperCase();
  if (!id && !identifier) throw new LinearCodeError(`${label} needs an id or identifier.`);
  return {
    ...(id ? { id } : {}),
    ...(identifier ? { identifier } : {}),
    ...(issue.title !== undefined ? { title: issue.title } : {}),
  };
}

/** Compare all supplied identity fields and retain metadata on an issue-less resume. */
function bindIssue(saved: LinearCodeExecution['issue'], supplied: LinearCodeInput['issue']): LinearCodeExecution['issue'] {
  const expected = normalizeIssue(saved, 'Stored session issue');
  const provided = normalizeIssue(supplied);
  if (!expected) {
    if (provided) throw new LinearCodeError('Session is not bound to a Linear issue.');
    return undefined;
  }
  if (!provided) return expected;
  let matched = false;
  if (expected.id !== undefined && provided.id !== undefined) {
    if (expected.id !== provided.id) throw new LinearCodeError(`Session is bound to a different Linear issue (${expected.identifier ?? expected.id}).`);
    matched = true;
  }
  if (expected.identifier !== undefined && provided.identifier !== undefined) {
    if (expected.identifier !== provided.identifier) throw new LinearCodeError(`Session is bound to issue ${expected.identifier}, not ${provided.identifier}.`);
    matched = true;
  }
  if (!matched) throw new LinearCodeError('Supplied Linear issue does not identify the issue bound to this session.');
  return { ...expected, ...(provided.title !== undefined ? { title: provided.title } : {}) };
}

function sessionStateFile(input: LinearCodeInput, options: LinearCodeRunOptions): string {
  return options.stateFile ?? join(sessionRoot(options), `${validateLinearCodeSessionId(input.sessionId)}.json`);
}

/** Save allocation and stdout tails, never the process environment or setup credentials. */
export async function saveLinearCodeSessionState(allocation: LinearCodeExecution, input: LinearCodeInput, options: LinearCodeRunOptions = {}): Promise<void> {
  const filename = sessionStateFile(input, await canonicalSessionOptions(options));
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(allocation, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, filename);
  } catch (error) {
    throw new LinearCodeError(`Cannot save Linear Code session state: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function loadLinearCodeSessionState(
  config: LinearCodeConfiguration,
  input: LinearCodeInput,
  options: LinearCodeRunOptions = {},
): Promise<LinearCodeExecution | undefined> {
  const scoped = await canonicalSessionOptions(options);
  const filename = sessionStateFile(input, scoped);
  let state: unknown;
  try { state = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new LinearCodeError(`Cannot load Linear Code session state: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new LinearCodeError(`Invalid session state ${filename}.`);
  const value = state as Record<string, unknown>;
  const allocation = state as unknown as LinearCodeExecution;
  if (typeof value.environmentId !== 'string') throw new LinearCodeError(`Session state ${filename} has no environment id.`);
  const environment = selectLinearCodeEnvironment(config, undefined, value.environmentId);
  const issue = bindIssue(normalizeIssue(allocation.issue, `Session state ${filename} issue`), input.issue);
  if (options.environmentId !== undefined && options.environmentId !== environment.id) {
    throw new LinearCodeError(`Session belongs to environment ${environment.id}, not ${options.environmentId}.`);
  }
  if (issue !== undefined) selectLinearCodeEnvironment(config, issue, environment.id);
  const status = value.status;
  if (typeof status !== 'string' || !['ready', 'running', 'completed', 'failed'].includes(status)) {
    throw new LinearCodeError(`Session state ${filename} has an invalid status.`);
  }
  const workspace = join(sessionRoot(scoped), validateLinearCodeSessionId(input.sessionId));
  if (allocation.environmentId !== environment.id || allocation.workspace !== workspace ||
    !COMMIT_OID.test(value.baseCommit as string) || typeof allocation.prepared !== 'boolean' ||
    !Array.isArray(allocation.steps) || typeof allocation.testExecuted !== 'boolean' ||
    allocation.steps.some(step => !step || typeof step !== 'object' ||
      !['prepare', 'investigate', 'implement', 'test'].includes(step.phase) ||
      typeof step.executable !== 'string' || step.executable.length === 0 || step.exitCode !== 0 ||
      !Number.isFinite(step.durationMs) || step.durationMs < 0 ||
      (typeof step.stdoutTail !== 'string') || (typeof step.stderrTail !== 'string') ||
      step.stdoutTail.length > OUTPUT_TAIL_CHARS || step.stderrTail.length > OUTPUT_TAIL_CHARS)) {
    throw new LinearCodeError(`Session state ${filename} does not match its configured repository workspace.`);
  }
  const canonical = await realpath(workspace).catch(() => undefined);
  if (!canonical || !samePath(canonical, workspace)) throw new LinearCodeError(`Session workspace ${workspace} is missing or not a canonical path.`);
  if (!LINEAR_CODE_MODES.includes(allocation.mode)) throw new LinearCodeError(`Session state ${filename} has an invalid phase.`);
  const sourceCommon = await realpath(resolve(environment.repository, await git(environment.repository, ['rev-parse', '--git-common-dir']))).catch(() => undefined);
  const sessionCommon = await realpath(resolve(workspace, await git(workspace, ['rev-parse', '--git-common-dir']))).catch(() => undefined);
  if (!sourceCommon || !sessionCommon || !samePath(sourceCommon, sessionCommon)) {
    throw new LinearCodeError(`Session ${filename} worktree does not belong to configured repository ${environment.repository}.`);
  }
  const { repository: _storedRepository, issue: _storedIssue, ...saved } = allocation;
  // The configured repository was checked against the Git common directory
  // above: never persist a stale source label when resuming this worktree.
  return { ...saved, ...(issue !== undefined ? { issue } : {}), repository: environment.repository, steps: [...allocation.steps], mode: input.mode ?? allocation.mode };
}

/**
 * Load configuration and allocate a session worktree. The records are retained
 * after completion: this is a checkout, not a disposal policy. No commands run
 * until the caller has recorded and serialized this allocation.
 */
export async function allocateLinearCodeSession(
  config: LinearCodeConfiguration,
  input: LinearCodeInput,
  options: LinearCodeRunOptions = {},
): Promise<LinearCodeExecution> {
  // Validate at the allocation API boundary too: invalid timers must not
  // create a session directory or resolve Git state before a command runs.
  validateLinearCodeTimeout(options.timeoutMs ?? 30 * 60 * 1000);
  const sessionId = validateLinearCodeSessionId(input.sessionId);
  const scoped = await canonicalSessionOptions(options);
  const workspace = join(sessionRoot(scoped), sessionId);
  const resumed = await loadLinearCodeSessionState(config, input, scoped);
  const selected = resumed
    ? selectLinearCodeEnvironment(config, undefined, resumed.environmentId)
    : selectLinearCodeEnvironment(config, input.issue, options.environmentId);
  const environment = { ...selected, repository: await canonicalRepositoryRoot(selected) };
  // Canonicalize missing paths through their existing ancestors before making
  // a directory: a rejected in-repository root must not be created, and an
  // entry named '..cache' is not the parent-directory path segment.
  const realParent = sessionRoot(scoped);
  assertSessionParentOutsideRepository(environment.repository, realParent);
  if (resumed) return resumed;
  const ref = environment.ref ?? 'HEAD';
  if (ref.startsWith('-') || /[\0\s]/.test(ref)) throw new LinearCodeError(`Environment ${environment.id} has an invalid ref.`);
  let baseCommit: string;
  try { baseCommit = await git(environment.repository, ['rev-parse', '--verify', `${ref}^{commit}`]); }
  catch { throw new LinearCodeError(`Environment ${environment.id} ref ${JSON.stringify(ref)} cannot be resolved.`); }
  if (!COMMIT_OID.test(baseCommit)) throw new LinearCodeError(`Environment ${environment.id} resolved an invalid commit.`);
  await mkdir(realParent, { recursive: true, mode: 0o700 });
  // Re-resolve after creation to catch a path changed concurrently by the
  // local operator before Git is allowed to create the session worktree.
  assertSessionParentOutsideRepository(environment.repository, await realpath(realParent));
  if (await access(workspace).then(() => true, () => false)) {
    throw new LinearCodeError(`Session ${sessionId} workspace already exists without resumable state; refusing to overwrite it.`);
  }
  await git(environment.repository, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', workspace, baseCommit]);
  const allocation: LinearCodeExecution = {
    environmentId: environment.id, repository: environment.repository, workspace, baseCommit,
    ...(input.issue !== undefined ? { issue: normalizeIssue(input.issue) } : {}),
    mode: input.mode ?? (input.action === 'created' ? 'implement' : 'investigate'),
    status: 'ready', prepared: false, steps: [], testExecuted: false,
  };
  await saveLinearCodeSessionState(allocation, input, scoped);
  return allocation;
}
function tail(value: string): string { return value.slice(-OUTPUT_TAIL_CHARS); }

export async function runLinearCodeSession(
  config: LinearCodeConfiguration,
  allocation: LinearCodeExecution,
  input: LinearCodeInput,
  options: LinearCodeRunOptions = {},
): Promise<LinearCodeExecution> {
  const scoped = await canonicalSessionOptions(options);
  const issue = bindIssue(allocation.issue, input.issue);
  const environment = selectLinearCodeEnvironment(config, issue, allocation.environmentId);
  const inherited = options.env ?? process.env;
  const timeoutMs = validateLinearCodeTimeout(options.timeoutMs ?? 30 * 60 * 1000);
  const execute = options.runCommand ?? runLinearCodeArgv;
  const prompt = buildLinearCodePrompt({ ...input, issue }, environment);
  const mode = input.mode ?? (input.action === 'created' ? allocation.mode : 'investigate');
  if (!LINEAR_CODE_MODES.includes(mode)) throw new LinearCodeError(`Unknown Linear Code mode ${JSON.stringify(String(mode))}.`);
  if (input.action === 'prompted' && input.mode === undefined && allocation.status === 'ready') allocation.mode = 'investigate';
  // Only an explicit test action needs a test command. Implementation may
  // succeed with testExecuted=false, and investigation never runs tests.
  if (mode === 'test' && !environment.commands.test) throw new LinearCodeError('An explicit test command is required.');
  allocation.mode = mode;
  allocation.status = 'running';
  allocation.steps = [];
  allocation.testExecuted = false;
  delete allocation.lastError;
  await saveLinearCodeSessionState(allocation, input, scoped);
  const phases: Array<'prepare' | LinearCodeMode> = [...(allocation.prepared ? [] : ['prepare' as const]), mode];
  if (mode === 'implement' && environment.commands.test) phases.push('test');
  try {
    for (const phase of phases) {
      let hadCommand = false;
      for await (const argv of commandsFor(environment, phase, prompt, issue)) {
        const env = phase === 'prepare' ? prepareEnvironment(environment, inherited) : codingEnvironment(environment, inherited);
        env.LINEAR_CODE_PHASE = phase;
        env.LINEAR_CODE_ISSUE = issue?.identifier ?? '';
        const runner = argv.length === 0 ? options.agent : execute;
        if (!runner) throw new LinearCodeError(`Internal ${phase} requested without a Dirgha agent adapter.`);
        const started = options.now?.() ?? Date.now();
        let result: LinearCodeCommandOutput;
        try {
          result = await runner({ phase, sessionId: input.sessionId, argv: argv.length > 0 ? argv : ['dirgha-internal-agent', prompt], cwd: allocation.workspace, env, timeoutMs });
        } catch (error) {
          if (error instanceof LinearCodeCommandError) throw error;
          throw new LinearCodeCommandError(`${phase} failed: ${error instanceof Error ? error.message : String(error)}`, phase, null, allocation.workspace);
        }
        hadCommand = true;
        allocation.steps.push({
          phase, executable: argv[0] ?? 'dirgha-internal-agent', exitCode: 0,
          durationMs: Math.max(0, (options.now?.() ?? Date.now()) - started),
          stdoutTail: tail(result.stdout), stderrTail: tail(result.stderr),
        });
        if (phase === 'test') allocation.testExecuted = true;
        await saveLinearCodeSessionState(allocation, input, scoped);
      }
      if (!hadCommand && phase === 'test' && input.mode === 'test') throw new LinearCodeError('An explicit test command is required.');
      if (phase === 'prepare') {
        allocation.prepared = true;
        await saveLinearCodeSessionState(allocation, input, scoped);
      }
    }
    allocation.status = 'completed';
    await saveLinearCodeSessionState(allocation, input, scoped);
    return allocation;
  } catch (error) {
    allocation.status = 'failed';
    if (error instanceof LinearCodeCommandError) {
      allocation.lastError = { phase: error.phase, message: tail(error.message), exitCode: error.exitCode };
    }
    await saveLinearCodeSessionState(allocation, input, scoped);
    throw error;
  }
}

/** Resolve the configured source, then lock without creating an in-repository root. */
export async function withLinearCodeSessionLock<T>(
  config: LinearCodeConfiguration,
  input: LinearCodeInput,
  options: LinearCodeRunOptions,
  operation: () => Promise<T>,
): Promise<T> {
  const scoped = await canonicalSessionOptions(options);
  // Loading is read-only. It lets an issue-less resume select its saved
  // repository without guessing among otherwise ambiguous environments.
  const resumed = await loadLinearCodeSessionState(config, input, scoped);
  const selected = resumed
    ? selectLinearCodeEnvironment(config, undefined, resumed.environmentId)
    : selectLinearCodeEnvironment(config, input.issue, options.environmentId);
  const repository = await canonicalRepositoryRoot(selected);
  const filename = sessionStateFile(input, scoped);
  const parent = dirname(filename);
  // The metadata file may be overridden independently of the worktree root.
  // Validate its actual directory both before and after a missing path is made.
  assertSessionParentOutsideRepository(repository, parent);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  assertSessionParentOutsideRepository(repository, await realpath(parent));
  let handle: Awaited<ReturnType<typeof open>>;
  try { handle = await open(`${filename}.lock`, 'wx', 0o600); }
  catch (error) {
    throw new LinearCodeError(`Cannot lock Linear Code session ${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const lock = `${filename}.lock`;
  try { return await operation(); }
  finally {
    // Never mask an agent/test failure with an incidental lock-close error.
    await handle.close().catch(() => undefined);
    try { await unlink(lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        stderr.write(`Cannot release Linear Code session lock ${lock}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }
}

/** Resolve direct executable argv without invoking a command interpreter. */
export function linearCodeLaunch(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
  nodePath = process.execPath,
): { executable: string; args: string[] } {
  const [executable = '', ...args] = argv;
  if (platform === 'win32') {
    const basename = executable.toLowerCase().replaceAll('\\', '/').split('/').at(-1);
    // npm ships a .cmd shim beside the standard Windows Node installation.
    // Node deliberately rejects .cmd with shell:false; running its JS CLI
    // directly preserves argument boundaries without enabling shell syntax.
    if (basename === 'npm' || basename === 'npm.cmd') {
      return { executable: nodePath, args: [win32.join(win32.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args] };
    }
    if (basename?.endsWith('.cmd') || basename?.endsWith('.bat')) {
      throw new LinearCodeError(`Command ${JSON.stringify(executable)} is a Windows batch shim, not a directly executable argv program. Invoke its executable or JavaScript entrypoint instead; Linear Code does not run an implicit shell.`);
    }
  }
  return { executable, args };
}

export async function runLinearCodeArgv(input: LinearCodeCommandInput): Promise<LinearCodeCommandOutput> {
  const timeoutMs = validateLinearCodeTimeout(input.timeoutMs);
  return new Promise((resolveCommand, rejectCommand) => {
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let outputExceeded = false;
    let timedOut = false;
    let settled = false;
    let terminationTimer: NodeJS.Timeout | undefined;
    // Use spawn rather than execFile here: execFile does not forward detached
    // to its own spawn call, so it cannot establish the promised process group.
    const { executable, args } = linearCodeLaunch(input.argv);
    const child = spawn(executable, args, {
      cwd: input.cwd, env: input.env, shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fail = (code: number | null, signal: NodeJS.Signals | null, cause?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (terminationTimer) clearTimeout(terminationTimer);
      const suffix = timedOut ? ` (timed out after ${timeoutMs}ms)` : '';
      const reason = outputExceeded ? ' exceeded the output limit' : suffix;
      const failure = code ?? signal;
      rejectCommand(new LinearCodeCommandError(
        `${input.phase} command ${JSON.stringify(executable)} exited ${String(failure)}${reason}: ${tail(cause?.message || stderr || stdout)}`,
        input.phase, code, input.cwd,
      ));
    };
    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (process.platform === 'win32' && pid !== undefined) {
        try {
          // Windows has no process-group signal; taskkill /T terminates the
          // whole tree without interpolating any user-controlled command text.
          const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore', shell: false, windowsHide: true,
          });
          killer.once('error', () => { try { child.kill(signal); } catch { /* already gone */ } });
          killer.unref();
        } catch {
          try { child.kill(signal); } catch { /* already gone */ }
        }
      } else if (pid !== undefined) {
        try { process.kill(-pid, signal); }
        catch { try { child.kill(signal); } catch { /* already gone */ } }
      } else {
        try { child.kill(signal); } catch { /* already gone */ }
      }
      // Descendants that inherited pipes must not hold a rejected command open
      // indefinitely. A deliberate daemon can still outlive its process group;
      // retain and supervise that case explicitly rather than claim quiescence.
      if (terminationTimer) clearTimeout(terminationTimer);
      terminationTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        fail(null, signal);
      }, TERMINATION_GRACE_MS);
    };
    const collect = (chunk: Buffer, isStderr: boolean): void => {
      const remaining = Math.max(0, MAX_OUTPUT_BYTES - outputBytes);
      outputBytes += chunk.length;
      const value = chunk.subarray(0, remaining).toString('utf8');
      if (isStderr) stderr += value;
      else stdout += value;
      if (outputBytes > MAX_OUTPUT_BYTES && !outputExceeded) {
        outputExceeded = true;
        killGroup(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
      }
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, true));
    child.once('error', error => fail(null, null, error));
    child.once('close', (code, signal) => {
      if (settled) return;
      clearTimeout(killTimer);
      if (terminationTimer) clearTimeout(terminationTimer);
      if (code === 0 && signal === null && !timedOut && !outputExceeded) {
        settled = true;
        resolveCommand({ stdout, stderr });
      } else fail(code, signal);
    });
    const killTimer = setTimeout(() => {
      timedOut = true;
      killGroup(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    }, timeoutMs);
    killTimer.unref();
  });
}
