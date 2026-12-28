/**
 * loop/dispatcher.ts — Tier 0: the autonomous dispatcher.
 *
 * One tick: reclaim stale locks, sync open PRs (merged -> done + cleanup),
 * pick ready tickets in priority order, enforce non-overlapping scope locks,
 * create an isolated worktree + branch per ticket, run the worker, run the
 * fast pre-flight checks, commit, push and open a PR with the structured
 * template and labels.
 *
 * Dry-run by default: `apply: false` plans everything and mutates nothing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { createTaskWorktree, removeTaskWorktree } from '../git/worktrees.js';
import type { TicketSource } from './board.js';
import { acquireScopeLock, readLocks, reclaimStaleLocks, releaseScopeLock } from './locks.js';
import type { GhRunner } from './merge.js';
import { parseTicketScope, scopesOverlap } from './scope.js';
import {
  DEFAULT_LABELS,
  DEFAULT_PREFLIGHT_COMMANDS,
  type LoopConfig,
  type LoopRunRecord,
  type LoopState,
  type LoopTicket,
  type ScopeLock,
  type TicketPlan,
} from './types.js';

export interface LoopPaths {
  stateDir: string;
  locksPath: string;
  runsPath: string;
  statePath: string;
}

export function loopPaths(cwd: string, stateDir?: string): LoopPaths {
  const dir = stateDir ?? join(cwd, '.dirgha', 'loop');
  return {
    stateDir: dir,
    locksPath: join(dir, 'locks.json'),
    runsPath: join(dir, 'runs.jsonl'),
    statePath: join(dir, 'state.json'),
  };
}

export function defaultLoopConfig(cwd: string, overrides: Partial<LoopConfig> = {}): LoopConfig {
  return {
    cwd,
    base: 'main',
    worktreeBase: '.dirgha/worktrees',
    stateDir: join(cwd, '.dirgha', 'loop'),
    maxParallel: 2,
    intervalSeconds: 120,
    preflightCommands: [...DEFAULT_PREFLIGHT_COMMANDS],
    maxAttempts: 3,
    blastRadius: { maxFiles: 15, maxLoc: 800 },
    ...overrides,
  };
}

export async function readRuns(path: string): Promise<LoopRunRecord[]> {
  try {
    const raw = await readFile(path, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LoopRunRecord);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function appendRun(path: string, record: LoopRunRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
}

export async function updateRun(
  path: string,
  ticket: string,
  patch: Partial<LoopRunRecord>,
): Promise<LoopRunRecord | undefined> {
  const runs = await readRuns(path);
  let updated: LoopRunRecord | undefined;
  const next = runs.map((run) => {
    if (run.ticket !== ticket) return run;
    updated = { ...run, ...patch };
    return updated;
  });
  if (!updated) return undefined;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${next.map((run) => JSON.stringify(run)).join('\n')}\n`, 'utf8');
  await rename(temporary, path);
  return updated;
}

export async function readLoopState(path: string): Promise<LoopState | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as LoopState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeLoopState(path: string, state: LoopState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

export function loopBranchName(ticket: Pick<LoopTicket, 'externalId' | 'title'>): string {
  const idPart = ticket.externalId
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  const slug = ticket.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 6)
    .join('-');
  return `loop/${idPart}${slug ? `-${slug}` : ''}`;
}

export function commitMessageFor(ticket: Pick<LoopTicket, 'externalId' | 'title'>): string {
  const title = ticket.title.trim();
  const conventional = /^(feat|fix|docs|test|refactor|chore|perf|ci|build|style)(\([^)]+\))?!?:\s+/i.test(title);
  const subject = conventional ? title : `feat: ${title}`;
  return `${subject} (${ticket.externalId})`;
}

export interface LoopWorktree {
  path: string;
  branch: string;
  repoRoot: string;
  baseCommit: string;
}

export interface WorktreeFactory {
  create(options: { repoRoot: string; branch: string; base: string; worktreeBase: string }): Promise<LoopWorktree>;
  remove(handle: LoopWorktree, force?: boolean): Promise<void>;
}

export const defaultWorktreeFactory: WorktreeFactory = {
  async create(options) {
    const handle = await createTaskWorktree({
      repoRoot: options.repoRoot,
      branch: options.branch,
      base: options.base,
      worktreeBase: options.worktreeBase,
      keepOnExit: true,
    });
    return {
      path: handle.path,
      branch: handle.branch,
      repoRoot: handle.repoRoot,
      baseCommit: handle.baseCommit,
    };
  },
  async remove(handle, force) {
    await removeTaskWorktree(handle, { force: force ?? true });
  },
};

export interface WorkerContext {
  ticket: LoopTicket;
  branch: string;
  worktree: string;
  env: Record<string, string>;
}

export interface WorkerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WorkerRunner = (context: WorkerContext) => Promise<WorkerResult>;

function shellInvocation(command: string): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', command] };
  }
  return { command: '/bin/sh', args: ['-c', command] };
}

export function createShellWorker(command: string, runner: CommandRunner = execCommandRunner): WorkerRunner {
  return async (context) => {
    const shell = shellInvocation(command);
    const result = await runner(shell.command, shell.args, { cwd: context.worktree, env: context.env });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  };
}

export function revertShaFromTicket(ticket: Pick<LoopTicket, 'description'>): string | undefined {
  const match = /Revert commit:\s*([0-9a-f]{7,40})/i.exec(ticket.description);
  return match?.[1];
}

export function defaultWorkerFor(
  config: LoopConfig,
  runner: CommandRunner = execCommandRunner,
): WorkerRunner {
  const configured = config.workerCommand ? createShellWorker(config.workerCommand, runner) : undefined;
  return async (context) => {
    if (configured) return configured(context);
    const labels = context.ticket.labels.map((label) => label.toLowerCase());
    const sha = revertShaFromTicket(context.ticket);
    if (labels.includes('revert') && sha) {
      const result = await runner('git', ['revert', '--no-edit', sha], {
        cwd: context.worktree,
        env: context.env,
      });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'No worker configured: pass --worker "<command>" or label the ticket revert with a "Revert commit: <sha>" line.',
    };
  };
}

export function parsePorcelainPaths(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const path = line.slice(3).trim();
    if (!path) continue;
    const renamed = path.includes(' -> ') ? path.split(' -> ').pop()! : path;
    paths.push(renamed.replace(/^"|"$/g, ''));
  }
  return paths;
}

export function preflightCommandsFor(config: LoopConfig, changedPaths: readonly string[]): string[] {
  const commands = [...config.preflightCommands];
  const testFiles = changedPaths.filter((path) => /(^|\/)(__tests__\/|tests?\/)|\.(test|spec)\.[cm]?[jt]sx?$/i.test(path));
  if (testFiles.length > 0) {
    commands.push(`npx vitest run --config vitest.offline.config.ts ${testFiles.map((path) => `"${path}"`).join(' ')}`);
  }
  return commands;
}

export interface PreflightStep {
  command: string;
  exitCode: number;
  outputTail: string;
}

export interface PreflightResult {
  ok: boolean;
  steps: PreflightStep[];
}

export async function runPreflight(
  commands: readonly string[],
  cwd: string,
  runner: CommandRunner = execCommandRunner,
  env?: Record<string, string>,
): Promise<PreflightResult> {
  const steps: PreflightStep[] = [];
  for (const command of commands) {
    const shell = shellInvocation(command);
    const result = await runner(shell.command, shell.args, { cwd, ...(env ? { env } : {}) });
    const output = `${result.stdout}\n${result.stderr}`.trim();
    steps.push({ command, exitCode: result.exitCode, outputTail: output.slice(-1200) });
    if (result.exitCode !== 0) return { ok: false, steps };
  }
  return { ok: true, steps };
}

export interface PrBodyInput {
  ticket: LoopTicket;
  scopePaths: readonly string[];
  risk: string;
  autoMerge: boolean;
  founderGateReasons: readonly string[];
  changedPaths: readonly string[];
  summary: string;
  verification: readonly PreflightStep[];
}

export function renderPrBody(input: PrBodyInput): string {
  const lines: string[] = [];
  lines.push('## Ticket');
  lines.push(`- ID: ${input.ticket.externalId}`);
  lines.push(`- Title: ${input.ticket.title}`);
  lines.push('');
  lines.push('## Touched paths');
  for (const path of input.changedPaths) lines.push(`- ${path}`);
  lines.push('');
  lines.push('## Scope');
  for (const path of input.scopePaths) lines.push(`- ${path}`);
  lines.push('');
  lines.push('## Risk tier');
  lines.push(`- risk: ${input.risk}`);
  lines.push(`- auto-merge: ${input.autoMerge ? 'yes' : 'no'}`);
  lines.push(`- founder-gate: ${input.founderGateReasons.length > 0 ? input.founderGateReasons.join('; ') : 'none'}`);
  lines.push('');
  lines.push('## What changed');
  lines.push(input.summary.trim() || input.ticket.title);
  lines.push('');
  lines.push('## Verification');
  for (const step of input.verification) {
    lines.push(`- \`${step.command}\` — exit ${step.exitCode}`);
  }
  lines.push('');
  lines.push('<!-- dirgha-loop -->');
  return `${lines.join('\n')}\n`;
}

export interface DispatcherDeps {
  config: LoopConfig;
  source: TicketSource;
  runner?: CommandRunner;
  gh?: GhRunner;
  worker?: WorkerRunner;
  worktrees?: WorktreeFactory;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface PlanResult {
  plans: TicketPlan[];
  locks: ScopeLock[];
}

export async function planLoop(deps: DispatcherDeps): Promise<PlanResult> {
  const paths = loopPaths(deps.config.cwd, deps.config.stateDir);
  const locks = await readLocks(paths.locksPath);
  const tickets = await deps.source.listReady();
  const plans: TicketPlan[] = [];
  for (const ticket of tickets) {
    const scope = parseTicketScope({ labels: ticket.labels, description: ticket.description });
    const blockedBy = locks
      .filter((lock) => lock.ticket !== ticket.id && scopesOverlap(lock.paths, scope.paths))
      .map((lock) => lock.ticket);
    let eligible = true;
    let reason: string | undefined;
    if (scope.paths.length === 0) {
      eligible = false;
      reason = 'no declared scope (add a "## Scope" section or scope:<glob> labels)';
    } else if (scope.founderGate) {
      eligible = false;
      reason = 'founder-gate ticket';
    } else if (!scope.autoMerge) {
      eligible = false;
      reason = 'auto-merge label missing';
    } else if (blockedBy.length > 0) {
      eligible = false;
      reason = `blocked by active lock(s): ${blockedBy.join(', ')}`;
    }
    plans.push({
      ticket,
      branch: loopBranchName(ticket),
      scope,
      blockedBy,
      eligible,
      ...(reason ? { reason } : {}),
    });
  }
  return { plans, locks };
}

export interface StartedRun {
  ticket: string;
  branch: string;
  worktree: string;
  status: LoopRunRecord['status'];
  pr?: number;
  prUrl?: string;
  detail?: string;
}

export interface SyncedRun {
  ticket: string;
  pr: number;
  outcome: 'merged' | 'closed' | 'open';
}

export interface TickResult {
  dryRun: boolean;
  synced: SyncedRun[];
  plans: TicketPlan[];
  started: StartedRun[];
  skipped: Array<{ ticket: string; reason: string }>;
}

function ghRunnerFor(deps: DispatcherDeps): GhRunner {
  const runner = deps.runner ?? execCommandRunner;
  return deps.gh ?? ((args, options) => runner('gh', args, { cwd: options.cwd }));
}

function parsePrNumber(url: string): number | undefined {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? Number(match[1]) : undefined;
}

function workerEnv(ticket: LoopTicket, branch: string, worktree: string): Record<string, string> {
  return {
    DIRGHA_WORK_ITEM_ID: ticket.id,
    DIRGHA_WORK_ITEM_EXTERNAL_ID: ticket.externalId,
    DIRGHA_WORK_ITEM_TITLE: ticket.title,
    DIRGHA_WORK_ITEM_STATUS: ticket.status,
    DIRGHA_WORK_ITEM_PROMPT: `${ticket.title}\n\n${ticket.description}`,
    DIRGHA_WORK_ITEM_ACCEPTANCE: JSON.stringify([]),
    DIRGHA_WORK_ITEM_BRANCH: branch,
    DIRGHA_LOOP_TICKET: ticket.externalId,
    DIRGHA_LOOP_BRANCH: branch,
    DIRGHA_WORKTREE: worktree,
  };
}

export interface TickOptions {
  apply?: boolean;
  maxParallel?: number;
}

export async function runLoopTick(deps: DispatcherDeps, options: TickOptions = {}): Promise<TickResult> {
  const apply = options.apply === true;
  const config = deps.config;
  const paths = loopPaths(config.cwd, config.stateDir);
  const runner = deps.runner ?? execCommandRunner;
  const gh = ghRunnerFor(deps);
  const worktrees = deps.worktrees ?? defaultWorktreeFactory;
  const worker = deps.worker ?? defaultWorkerFor(config, runner);
  const now = () => (deps.now ? deps.now() : new Date());
  const log = deps.log ?? (() => {});
  const maxParallel = options.maxParallel ?? config.maxParallel;

  const result: TickResult = { dryRun: !apply, synced: [], plans: [], started: [], skipped: [] };

  if (apply) {
    const reclaimed = await reclaimStaleLocks(paths.locksPath, { now });
    for (const lock of reclaimed) log(`reclaimed stale lock ${lock.ticket}`);
  }

  const runs = await readRuns(paths.runsPath);
  for (const run of runs.filter((entry) => entry.status === 'pr_open' && entry.pr !== undefined)) {
    const pr = run.pr!;
    const view = await gh(['pr', 'view', String(pr), '--json', 'state,mergedAt,url'], { cwd: config.cwd });
    if (view.exitCode !== 0) {
      result.synced.push({ ticket: run.ticket, pr, outcome: 'open' });
      continue;
    }
    const state = JSON.parse(view.stdout) as { state?: string; mergedAt?: string | null; url?: string };
    const prUrl = state.url ?? run.prUrl ?? `PR #${pr}`;
    if (state.state === 'MERGED') {
      result.synced.push({ ticket: run.ticket, pr, outcome: 'merged' });
      if (apply) {
        await deps.source.markDone(run.ticket, `Merged ${prUrl}`);
        await releaseScopeLock(paths.locksPath, run.ticket);
        if (run.worktree) {
          try {
            await worktrees.remove(
              { path: run.worktree, branch: run.branch, repoRoot: config.cwd, baseCommit: '' },
              true,
            );
          } catch {
            // worktree may already be gone
          }
        }
        await updateRun(paths.runsPath, run.ticket, {
          status: 'merged',
          finishedAt: now().toISOString(),
          prUrl,
        });
      }
    } else if (state.state === 'CLOSED') {
      result.synced.push({ ticket: run.ticket, pr, outcome: 'closed' });
      if (apply) {
        await deps.source.markNeedsHuman(run.ticket, `PR closed without merging: ${prUrl}`);
        await releaseScopeLock(paths.locksPath, run.ticket);
        if (run.worktree) {
          try {
            await worktrees.remove(
              { path: run.worktree, branch: run.branch, repoRoot: config.cwd, baseCommit: '' },
              true,
            );
          } catch {
            // worktree may already be gone
          }
        }
        await updateRun(paths.runsPath, run.ticket, {
          status: 'needs_human',
          finishedAt: now().toISOString(),
          detail: 'PR closed without merging',
        });
      }
    } else {
      result.synced.push({ ticket: run.ticket, pr, outcome: 'open' });
    }
  }

  const plan = await planLoop(deps);
  result.plans = plan.plans;
  const activeLocks = plan.locks.length;
  let slots = Math.max(0, maxParallel - activeLocks);

  for (const entry of plan.plans) {
    if (!entry.eligible) {
      result.skipped.push({ ticket: entry.ticket.id, reason: entry.reason ?? 'not eligible' });
      continue;
    }
    if (slots <= 0) {
      result.skipped.push({ ticket: entry.ticket.id, reason: 'max parallel workers reached' });
      continue;
    }
    if (!apply) {
      result.started.push({
        ticket: entry.ticket.id,
        branch: entry.branch,
        worktree: join(config.cwd, config.worktreeBase, entry.branch.replace(/\//g, '_')),
        status: 'claimed',
        detail: 'dry run',
      });
      slots -= 1;
      continue;
    }

    const lock = await acquireScopeLock(paths.locksPath, {
      ticket: entry.ticket.id,
      branch: entry.branch,
      paths: entry.scope.paths,
      pid: process.pid,
    }, { now });
    if (!lock.acquired) {
      result.skipped.push({
        ticket: entry.ticket.id,
        reason: `blocked by active lock(s): ${lock.conflicts.map((conflict) => conflict.ticket).join(', ')}`,
      });
      continue;
    }
    slots -= 1;

    const startedAt = now().toISOString();
    let worktree: LoopWorktree | undefined;
    const fail = async (detail: string): Promise<void> => {
      log(`ticket ${entry.ticket.id} failed: ${detail}`);
      await deps.source.release(entry.ticket.id, `Loop worker failed: ${detail}`);
      await releaseScopeLock(paths.locksPath, entry.ticket.id);
      if (worktree) {
        try {
          await worktrees.remove(worktree, true);
        } catch {
          // best effort
        }
      }
      await updateRun(paths.runsPath, entry.ticket.id, {
        status: 'failed',
        finishedAt: now().toISOString(),
        detail,
      });
      result.started.push({
        ticket: entry.ticket.id,
        branch: entry.branch,
        worktree: worktree?.path ?? '',
        status: 'failed',
        detail,
      });
    };

    try {
      worktree = await worktrees.create({
        repoRoot: config.cwd,
        branch: entry.branch,
        base: config.base,
        worktreeBase: config.worktreeBase,
      });
    } catch (error) {
      await releaseScopeLock(paths.locksPath, entry.ticket.id);
      result.skipped.push({
        ticket: entry.ticket.id,
        reason: `worktree creation failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    await deps.source.claim(
      entry.ticket.id,
      `Dirgha loop claimed ${entry.ticket.id} on branch \`${entry.branch}\` (worktree \`${worktree.path}\`).`,
    );
    await appendRun(paths.runsPath, {
      ticket: entry.ticket.id,
      title: entry.ticket.title,
      branch: entry.branch,
      worktree: worktree.path,
      status: 'claimed',
      attempts: 1,
      startedAt,
    });

    const env = workerEnv(entry.ticket, entry.branch, worktree.path);
    const workerResult = await worker({ ticket: entry.ticket, branch: entry.branch, worktree: worktree.path, env });
    if (workerResult.exitCode !== 0) {
      const detail = (workerResult.stderr || workerResult.stdout).trim().slice(0, 500) || `worker exited ${workerResult.exitCode}`;
      await fail(`worker exited ${workerResult.exitCode}: ${detail}`);
      continue;
    }

    const status = await runner('git', ['status', '--porcelain'], { cwd: worktree.path });
    const changedPaths = parsePorcelainPaths(status.stdout);
    if (changedPaths.length === 0) {
      await fail('worker made no changes');
      continue;
    }

    const preflight = await runPreflight(preflightCommandsFor(config, changedPaths), worktree.path, runner, env);
    if (!preflight.ok) {
      const failing = preflight.steps.find((step) => step.exitCode !== 0);
      await fail(`pre-flight failed: \`${failing?.command ?? 'unknown'}\` exit ${failing?.exitCode ?? 1}: ${(failing?.outputTail ?? '').slice(-300)}`);
      continue;
    }

    const add = await runner('git', ['add', '-A'], { cwd: worktree.path });
    if (add.exitCode !== 0) {
      await fail(`git add failed: ${(add.stderr || add.stdout).trim().slice(0, 300)}`);
      continue;
    }
    const commit = await runner('git', ['commit', '-s', '-m', commitMessageFor(entry.ticket)], {
      cwd: worktree.path,
      env,
    });
    if (commit.exitCode !== 0) {
      await fail(`git commit failed: ${(commit.stderr || commit.stdout).trim().slice(0, 300)}`);
      continue;
    }
    const push = await runner('git', ['push', '-u', 'origin', entry.branch], { cwd: worktree.path });
    if (push.exitCode !== 0) {
      await fail(`git push failed: ${(push.stderr || push.stdout).trim().slice(0, 300)}`);
      continue;
    }

    const touched = await runner('git', ['diff', '--name-only', `${config.base}...HEAD`], { cwd: worktree.path });
    const touchedPaths = touched.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const body = renderPrBody({
      ticket: entry.ticket,
      scopePaths: entry.scope.paths,
      risk: entry.scope.risk,
      autoMerge: entry.scope.autoMerge,
      founderGateReasons: [],
      changedPaths: touchedPaths.length > 0 ? touchedPaths : changedPaths,
      summary: workerResult.stdout.trim().slice(0, 1000) || entry.ticket.title,
      verification: preflight.steps,
    });
    const bodyPath = join(paths.stateDir, `pr-body-${entry.ticket.externalId.replace(/[^A-Za-z0-9._-]+/g, '_')}.md`);
    await mkdir(dirname(bodyPath), { recursive: true });
    await writeFile(bodyPath, body, 'utf8');

    const created = await gh(
      [
        'pr',
        'create',
        '--base',
        config.base,
        '--head',
        entry.branch,
        '--title',
        commitMessageFor(entry.ticket),
        '--body-file',
        bodyPath,
      ],
      { cwd: worktree.path },
    );
    if (created.exitCode !== 0) {
      await fail(`gh pr create failed: ${(created.stderr || created.stdout).trim().slice(0, 300)}`);
      continue;
    }
    const prUrl = created.stdout.trim().split(/\s+/).find((token) => token.startsWith('https://')) ?? created.stdout.trim();
    const pr = parsePrNumber(prUrl);
    if (pr !== undefined) {
      const labels = [DEFAULT_LABELS.autoMerge, `${DEFAULT_LABELS.riskPrefix}${entry.scope.risk}`];
      const edit = await gh(['pr', 'edit', String(pr), ...labels.flatMap((label) => ['--add-label', label])], {
        cwd: worktree.path,
      });
      if (edit.exitCode !== 0) log(`label add failed for PR #${pr}: ${(edit.stderr || edit.stdout).trim()}`);
    }
    await deps.source.markInReview(entry.ticket.id, prUrl);
    await updateRun(paths.runsPath, entry.ticket.id, {
      status: 'pr_open',
      pr,
      prUrl,
    });
    result.started.push({
      ticket: entry.ticket.id,
      branch: entry.branch,
      worktree: worktree.path,
      status: 'pr_open',
      ...(pr !== undefined ? { pr } : {}),
      prUrl,
    });
  }

  return result;
}

export interface DaemonOptions {
  intervalSeconds?: number;
  maxTicks?: number;
  signal?: AbortSignal;
  onTick?: (result: TickResult) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runLoopDaemon(deps: DispatcherDeps, options: DaemonOptions = {}): Promise<void> {
  const paths = loopPaths(deps.config.cwd, deps.config.stateDir);
  const intervalSeconds = options.intervalSeconds ?? deps.config.intervalSeconds;
  const sleep = options.sleep ?? defaultSleep;
  const state: LoopState = (await readLoopState(paths.statePath)) ?? {
    version: 1,
    running: false,
    intervalSeconds,
    maxParallel: deps.config.maxParallel,
    ticks: 0,
  };
  state.running = true;
  state.pid = process.pid;
  state.startedAt = state.startedAt ?? new Date().toISOString();
  state.updatedAt = new Date().toISOString();
  state.intervalSeconds = intervalSeconds;
  state.maxParallel = deps.config.maxParallel;
  await writeLoopState(paths.statePath, state);

  let ticks = 0;
  try {
    while (!options.signal?.aborted && (options.maxTicks === undefined || ticks < options.maxTicks)) {
      const result = await runLoopTick(deps, { apply: true });
      ticks += 1;
      state.ticks += 1;
      state.lastTickAt = new Date().toISOString();
      state.updatedAt = state.lastTickAt;
      delete state.lastError;
      await writeLoopState(paths.statePath, state);
      options.onTick?.(result);
      if (options.maxTicks !== undefined && ticks >= options.maxTicks) break;
      await sleep(intervalSeconds * 1000, options.signal);
    }
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    state.running = false;
    state.updatedAt = new Date().toISOString();
    await writeLoopState(paths.statePath, state);
  }
}
