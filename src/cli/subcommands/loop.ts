/**
 * `dirgha loop` — the autonomous Build -> Test -> Auto-Merge pipeline.
 *
 * Subcommands:
 *   dirgha loop plan [--board <path>] [--json]
 *   dirgha loop tick [--apply] [--max-parallel <n>] [--worker <cmd>]
 *                    [--board <path>] [--base <branch>] [--json]
 *   dirgha loop run [--interval <sec>] [--max-ticks <n>] [--max-parallel <n>]
 *                   [--worker <cmd>] [--board <path>] [--json]
 *   dirgha loop start [--interval <sec>] [--max-parallel <n>] [--worker <cmd>]
 *                     [--board <path>] [--json]
 *   dirgha loop stop [--json]
 *   dirgha loop status [--json]
 *   dirgha loop review --pr <n> [--repo <owner/name>] [--model <m>] [--apply] [--json]
 *   dirgha loop merge --pr <n> [--repo <owner/name>] [--auto] [--apply] [--json]
 *   dirgha loop postmerge [--workflow <file>] [--limit <n>] [--board <path>]
 *                         [--apply] [--json]
 *   dirgha loop setup [--repo <owner/name>] [--apply] [--json]
 *
 * `tick`, `review`, `merge`, `postmerge` and `setup` are dry-run by default;
 * pass `--apply` to mutate. `start` launches a detached `loop run` daemon.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stderr, stdout } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import {
  collectRegressions,
  createBoardTicketSource,
  createLocalTicketSource,
  defaultLoopConfig,
  evaluateAutoMerge,
  fetchPrState,
  fileRegressionTickets,
  isPidAlive,
  loopPaths,
  mergePullRequest,
  planLoop,
  readLocks,
  readLoopState,
  readRuns,
  renderReviewComment,
  reviewPullRequest,
  runLoopDaemon,
  runLoopTick,
  runModelReviewIfConfigured,
  setCommitStatus,
  writeLoopState,
  type GhRunner,
  type LoopConfig,
  type LoopState,
  type TicketSource,
} from '../../loop/index.js';
import type { ChangedFile } from '../../loop/types.js';

const HELP = `Usage: dirgha loop <command> [options]

Autonomous Build -> Test -> Auto-Merge pipeline wired into the native work
tracker (.dirgha/work/items.json) or a board.jsonl file.

Commands:
  plan [--board <path>] [--json]
      Dry-run: ready tickets in priority order, scope locks and eligibility.
  tick [--apply] [--max-parallel <n>] [--worker <cmd>] [--board <path>]
       [--base <branch>] [--json]
      One dispatcher pass: sync open PRs, claim ready tickets, create an
      isolated worktree + branch, run the worker, run pre-flight checks,
      commit, push and open a PR with the structured template and labels.
      Dry-run by default.
  run [--interval <sec>] [--max-ticks <n>] [--max-parallel <n>]
      [--worker <cmd>] [--board <path>] [--json]
      Foreground daemon: tick --apply every interval seconds.
  start [--interval <sec>] [--max-parallel <n>] [--worker <cmd>]
        [--board <path>] [--json]
      Start the dispatcher daemon in the background (pid in
      .dirgha/loop/state.json).
  stop [--json]
      Stop the background dispatcher.
  status [--json]
      Daemon state, active scope locks and recent runs.
  review --pr <n> [--repo <owner/name>] [--model <m>] [--apply] [--json]
      Deterministic diff review (scope, tests, founder-gate, blast radius)
      plus optional model review. --apply posts the review comment and sets
      the river-review commit status on the exact head.
  merge --pr <n> [--repo <owner/name>] [--auto] [--apply] [--json]
      Evaluate auto-merge eligibility and merge with --match-head-commit
      (or enable GitHub auto-merge with --auto).
  postmerge [--workflow <file>] [--limit <n>] [--board <path>] [--apply]
            [--json]
      Read failed post-merge heavy runs on main and file P0 regression
      tickets in the tracker / board.jsonl (deduped by commit SHA).
  setup [--repo <owner/name>] [--apply] [--json]
      Print or run scripts/setup-auto-merge.sh for the repository.

Options:
  --apply               Perform mutations (default: dry run).
  --json                Machine-readable output.
  --help, -h            Show this help.
`;

function asNumber(value: string | boolean | undefined): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function makeSource(flags: Record<string, string | boolean>, cwd: string): TicketSource {
  const boardPath = typeof flags.board === 'string' ? flags.board : undefined;
  return boardPath ? createBoardTicketSource({ path: boardPath }) : createLocalTicketSource({ cwd });
}

function makeConfig(flags: Record<string, string | boolean>, cwd: string): LoopConfig {
  const maxParallel = asNumber(flags['max-parallel']);
  const interval = asNumber(flags.interval);
  return defaultLoopConfig(cwd, {
    ...(typeof flags.base === 'string' ? { base: flags.base } : {}),
    ...(typeof flags.worker === 'string' ? { workerCommand: flags.worker } : {}),
    ...(typeof flags.board === 'string' ? { boardPath: flags.board } : {}),
    ...(maxParallel !== undefined ? { maxParallel } : {}),
    ...(interval !== undefined ? { intervalSeconds: interval } : {}),
  });
}

function makeGh(runner: CommandRunner, cwd: string): GhRunner {
  return (args, options) => runner('gh', args, { cwd: options.cwd ?? cwd });
}

async function resolveRepo(gh: GhRunner, cwd: string, flagRepo: string | undefined): Promise<string> {
  if (flagRepo) return flagRepo;
  const result = await gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`Could not resolve repository (pass --repo owner/name): ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

export interface LoopCliDeps {
  runner?: CommandRunner;
  /** Injectable sleep for daemon tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createLoopSubcommand(deps: LoopCliDeps = {}): Subcommand {
  const runner = deps.runner ?? execCommandRunner;

  async function runPlan(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const config = makeConfig(flags, cwd);
    const source = makeSource(flags, cwd);
    const result = await planLoop({ config, source, runner });
    if (flags.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (result.plans.length === 0) {
      stdout.write('No ready tickets.\n');
      return 0;
    }
    for (const plan of result.plans) {
      const state = plan.eligible ? 'ready' : `skip (${plan.reason})`;
      stdout.write(`${plan.ticket.id}  [${state}]  ${plan.ticket.title}\n`);
      stdout.write(`  branch: ${plan.branch}\n`);
      stdout.write(`  scope: ${plan.scope.paths.join(', ') || '(none)'}  risk: ${plan.scope.risk}\n`);
    }
    return 0;
  }

  async function runTick(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const config = makeConfig(flags, cwd);
    const source = makeSource(flags, cwd);
    const result = await runLoopTick(
      { config, source, runner },
      { apply: flags.apply === true, maxParallel: config.maxParallel },
    );
    if (flags.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    stdout.write(`${result.dryRun ? 'Loop tick (dry run)' : 'Loop tick'}\n`);
    for (const synced of result.synced) {
      stdout.write(`  sync: ${synced.ticket} PR #${synced.pr} -> ${synced.outcome}\n`);
    }
    for (const started of result.started) {
      stdout.write(
        `  ${started.status === 'pr_open' ? 'opened' : started.status}: ${started.ticket} (${started.branch})${started.prUrl ? ` ${started.prUrl}` : ''}${started.detail ? ` — ${started.detail}` : ''}\n`,
      );
    }
    for (const skipped of result.skipped) {
      stdout.write(`  skipped: ${skipped.ticket} — ${skipped.reason}\n`);
    }
    if (result.dryRun) stdout.write('Dry run: nothing was written. Re-run with --apply.\n');
    return 0;
  }

  async function runRun(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const config = makeConfig(flags, cwd);
    const source = makeSource(flags, cwd);
    const maxTicks = asNumber(flags['max-ticks']);
    await runLoopDaemon(
      { config, source, runner },
      {
        intervalSeconds: config.intervalSeconds,
        ...(maxTicks !== undefined ? { maxTicks } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        onTick: (result) => {
          if (flags.json) stdout.write(`${JSON.stringify(result)}\n`);
          else stdout.write(`tick: ${result.started.length} started, ${result.synced.length} synced, ${result.skipped.length} skipped\n`);
        },
      },
    );
    return 0;
  }

  async function runStart(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const config = makeConfig(flags, cwd);
    const paths = loopPaths(cwd, config.stateDir);
    const existing = await readLoopState(paths.statePath);
    if (existing?.running && isPidAlive(existing.pid)) {
      if (flags.json) stdout.write(`${JSON.stringify({ started: false, reason: 'already running', state: existing }, null, 2)}\n`);
      else stdout.write(`Loop already running (pid ${existing.pid}).\n`);
      return 0;
    }
    const args = ['loop', 'run', '--interval', String(config.intervalSeconds), '--max-parallel', String(config.maxParallel)];
    if (config.workerCommand) args.push('--worker', config.workerCommand);
    if (config.boardPath) args.push('--board', config.boardPath);
    if (typeof flags.base === 'string') args.push('--base', flags.base);
    const entry = process.argv[1];
    if (!entry) throw new Error('Cannot resolve the CLI entry point to start the loop daemon.');
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    const state: LoopState = {
      version: 1,
      pid: child.pid,
      running: true,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      intervalSeconds: config.intervalSeconds,
      maxParallel: config.maxParallel,
      ticks: existing?.ticks ?? 0,
    };
    await writeLoopState(paths.statePath, state);
    if (flags.json) stdout.write(`${JSON.stringify({ started: true, pid: child.pid, state }, null, 2)}\n`);
    else stdout.write(`Loop started (pid ${child.pid ?? 'unknown'}); state at ${paths.statePath}\n`);
    return 0;
  }

  async function runStop(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const paths = loopPaths(cwd);
    const state = await readLoopState(paths.statePath);
    if (!state || !state.pid || !isPidAlive(state.pid)) {
      if (state) {
        state.running = false;
        delete state.pid;
        state.updatedAt = new Date().toISOString();
        await writeLoopState(paths.statePath, state);
      }
      if (flags.json) stdout.write(`${JSON.stringify({ stopped: false, reason: 'not running' }, null, 2)}\n`);
      else stdout.write('Loop is not running.\n');
      return 0;
    }
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    state.running = false;
    delete state.pid;
    state.updatedAt = new Date().toISOString();
    await writeLoopState(paths.statePath, state);
    if (flags.json) stdout.write(`${JSON.stringify({ stopped: true, pid: state.pid ?? null }, null, 2)}\n`);
    else stdout.write(`Loop stopped (pid ${state.pid}).\n`);
    return 0;
  }

  async function runStatus(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const paths = loopPaths(cwd);
    const state = await readLoopState(paths.statePath);
    const locks = await readLocks(paths.locksPath);
    const runs = await readRuns(paths.runsPath);
    const payload = {
      state: state ?? null,
      running: Boolean(state?.running && isPidAlive(state.pid)),
      locks,
      runs: runs.slice(-20),
    };
    if (flags.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    stdout.write(`Loop: ${payload.running ? `running (pid ${state?.pid})` : 'stopped'}${state?.lastTickAt ? `, last tick ${state.lastTickAt}` : ''}\n`);
    stdout.write(`Active locks: ${locks.length}\n`);
    for (const lock of locks) stdout.write(`  ${lock.ticket}  ${lock.paths.join(', ')}  (${lock.branch})\n`);
    stdout.write(`Recent runs: ${runs.length}\n`);
    for (const run of runs.slice(-10)) {
      stdout.write(`  ${run.ticket}  [${run.status}]  ${run.branch}${run.prUrl ? `  ${run.prUrl}` : ''}\n`);
    }
    return 0;
  }

  async function runReview(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const prRaw = typeof flags.pr === 'string' ? flags.pr : '';
    if (!/^\d+$/.test(prRaw)) throw new Error('loop review requires --pr <number>.');
    const pr = Number(prRaw);
    const gh = makeGh(runner, cwd);
    const repoFlag = typeof flags.repo === 'string' ? flags.repo : undefined;
    const repo = await resolveRepo(gh, cwd, repoFlag);
    const repoArgs = repoFlag ? ['--repo', repoFlag] : [];
    const view = await gh(
      [
        'pr',
        'view',
        String(pr),
        ...repoArgs,
        '--json',
        'number,url,title,headRefOid,labels,isDraft,mergeable,body,files',
      ],
      { cwd },
    );
    if (view.exitCode !== 0) {
      throw new Error(`gh pr view ${pr} failed: ${(view.stderr || view.stdout).trim()}`);
    }
    const raw = JSON.parse(view.stdout) as {
      number?: number;
      url?: string;
      title?: string;
      headRefOid?: string;
      labels?: Array<{ name?: string } | string>;
      body?: string;
      files?: Array<{ path?: string; additions?: number; deletions?: number }>;
    };
    const diff = await gh(['pr', 'diff', String(pr), ...repoArgs], { cwd });
    if (diff.exitCode !== 0) {
      throw new Error(`gh pr diff ${pr} failed: ${(diff.stderr || diff.stdout).trim()}`);
    }
    const files: ChangedFile[] = (raw.files ?? [])
      .filter((file) => typeof file.path === 'string')
      .map((file) => ({
        path: file.path as string,
        ...(typeof file.additions === 'number' ? { additions: file.additions } : {}),
        ...(typeof file.deletions === 'number' ? { deletions: file.deletions } : {}),
      }));
    const labels = (raw.labels ?? [])
      .map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
      .filter(Boolean);
    const headSha = raw.headRefOid ?? '';
    const model = await runModelReviewIfConfigured(diff.stdout, {
      base: 'main',
      head: headSha,
      ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
    });
    const verdict = reviewPullRequest({
      files,
      diffText: diff.stdout,
      body: raw.body ?? '',
      labels,
      modelFindings: model.findings,
      modelReview: model.summary,
    });
    const comment = renderReviewComment(verdict, {
      pr,
      headSha,
      reviewer: model.summary.ran ? 'dirgha-loop-review' : 'dirgha-loop-guard',
      ...(model.summary.model ? { model: model.summary.model } : {}),
    });
    if (flags.apply === true) {
      const bodyPath = join(cwd, '.dirgha', 'loop', `review-pr-${pr}.md`);
      await mkdir(join(cwd, '.dirgha', 'loop'), { recursive: true, mode: 0o700 });
      await writeFile(bodyPath, comment, 'utf8');
      const posted = await gh(['pr', 'comment', String(pr), ...repoArgs, '--body-file', bodyPath], { cwd });
      if (posted.exitCode !== 0) {
        throw new Error(`gh pr comment failed: ${(posted.stderr || posted.stdout).trim()}`);
      }
      const status = await setCommitStatus(gh, cwd, {
        repo,
        sha: headSha,
        state: verdict.ok ? 'success' : 'failure',
        description: verdict.summary,
        ...(raw.url ? { targetUrl: raw.url } : {}),
      });
      if (status.exitCode !== 0) {
        throw new Error(`setting river-review status failed: ${(status.stderr || status.stdout).trim()}`);
      }
    }
    if (flags.json) {
      stdout.write(`${JSON.stringify({ pr, repo, headSha, verdict, comment, applied: flags.apply === true }, null, 2)}\n`);
    } else {
      stdout.write(`${verdict.ok ? 'PASS' : 'FAIL'} — ${verdict.summary}\n`);
      for (const finding of verdict.findings) {
        stdout.write(`  [${finding.severity}] ${finding.rule}: ${finding.message}\n`);
      }
      if (flags.apply !== true) stdout.write('Dry run: pass --apply to post the comment and set river-review.\n');
    }
    return verdict.ok ? 0 : 1;
  }

  async function runMerge(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const prRaw = typeof flags.pr === 'string' ? flags.pr : '';
    if (!/^\d+$/.test(prRaw)) throw new Error('loop merge requires --pr <number>.');
    const pr = Number(prRaw);
    const gh = makeGh(runner, cwd);
    const repoFlag = typeof flags.repo === 'string' ? flags.repo : undefined;
    const state = await fetchPrState(gh, cwd, pr);
    const decision = evaluateAutoMerge(state);
    const auto = flags.auto === true;
    const labels = state.labels.map((label) => label.toLowerCase());
    const autoEligible =
      auto &&
      labels.includes('auto-merge') &&
      !labels.includes('founder-gate') &&
      !labels.includes('needs-human') &&
      !state.isDraft &&
      state.reviewStatus?.state === 'success' &&
      Boolean(state.reviewStatus.creator) &&
      Boolean(state.author) &&
      state.reviewStatus.creator !== state.author;
    let merged = false;
    let detail = '';
    if (flags.apply === true) {
      if (decision.eligible) {
        const result = await mergePullRequest(gh, cwd, { pr, sha: state.headSha, auto: false });
        merged = result.exitCode === 0;
        detail = (result.stderr || result.stdout).trim();
      } else if (autoEligible) {
        const result = await mergePullRequest(gh, cwd, { pr, auto: true });
        merged = result.exitCode === 0;
        detail = (result.stderr || result.stdout).trim();
      }
    }
    const payload = { pr, repo: repoFlag ?? null, state, decision, autoEligible, applied: flags.apply === true, merged, detail };
    if (flags.json) stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else {
      stdout.write(`PR #${pr}: ${decision.eligible ? 'eligible' : `not eligible (${decision.reasons.join('; ')})`}\n`);
      if (flags.apply === true) stdout.write(merged ? `Merged: ${detail}\n` : `Not merged${detail ? `: ${detail}` : ''}\n`);
      else stdout.write('Dry run: pass --apply to merge.\n');
    }
    return decision.eligible || autoEligible ? 0 : 1;
  }

  async function runPostmerge(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const gh = makeGh(runner, cwd);
    const workflow = typeof flags.workflow === 'string' ? flags.workflow : 'ci-heavy.yml';
    const limit = asNumber(flags.limit) ?? 10;
    const regressions = await collectRegressions(gh, cwd, { workflow, limit });
    const source = makeSource(flags, cwd);
    let created: unknown[] = [];
    let skipped: unknown[] = [];
    if (flags.apply === true) {
      const result = await fileRegressionTickets({ source, regressions });
      created = result.created;
      skipped = result.skipped;
    }
    const payload = { workflow, regressions: regressions.length, created, skipped, applied: flags.apply === true };
    if (flags.json) stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else {
      stdout.write(`Post-merge regressions: ${regressions.length} failed run(s) on main (${workflow})\n`);
      for (const regression of regressions) {
        stdout.write(`  ${regression.run.headSha.slice(0, 12)}  ${regression.run.conclusion}  ${regression.run.url ?? regression.run.databaseId}\n`);
      }
      if (flags.apply !== true) stdout.write('Dry run: pass --apply to file P0 tickets.\n');
      else stdout.write(`Filed ${created.length} ticket(s), skipped ${skipped.length}.\n`);
    }
    return 0;
  }

  async function runSetup(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const gh = makeGh(runner, cwd);
    const repo = await resolveRepo(gh, cwd, typeof flags.repo === 'string' ? flags.repo : undefined);
    const script = join(cwd, 'scripts', 'setup-auto-merge.sh');
    if (flags.apply !== true) {
      if (flags.json) stdout.write(`${JSON.stringify({ repo, script, command: `bash scripts/setup-auto-merge.sh ${repo}`, applied: false }, null, 2)}\n`);
      else stdout.write(`Would run: bash scripts/setup-auto-merge.sh ${repo}\n`);
      return 0;
    }
    const result = await runner('bash', [script, repo], { cwd });
    if (flags.json) stdout.write(`${JSON.stringify({ repo, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }, null, 2)}\n`);
    else stdout.write(result.stdout || result.stderr);
    return result.exitCode;
  }

  return {
    name: 'loop',
    description: 'Autonomous Build -> Test -> Auto-Merge pipeline (dispatcher, review, merge, post-merge)',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 2 : 0;
      }
      const sub = positionals[0];
      try {
        switch (sub) {
          case 'plan':
            return await runPlan(flags, cwd);
          case 'tick':
            return await runTick(flags, cwd);
          case 'run':
            return await runRun(flags, cwd);
          case 'start':
            return await runStart(flags, cwd);
          case 'stop':
            return await runStop(flags, cwd);
          case 'status':
            return await runStatus(flags, cwd);
          case 'review':
            return await runReview(flags, cwd);
          case 'merge':
            return await runMerge(flags, cwd);
          case 'postmerge':
            return await runPostmerge(flags, cwd);
          case 'setup':
            return await runSetup(flags, cwd);
          default:
            stderr.write(`Unknown loop command '${sub}'. Run 'dirgha loop --help'.\n`);
            return 2;
        }
      } catch (error) {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    },
  };
}

export const loopSubcommand: Subcommand = createLoopSubcommand();
