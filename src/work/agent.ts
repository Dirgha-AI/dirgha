/**
 * work/agent.ts — the work-item agent loop: pick → start → run → link PR →
 * comment → close, all against Dirgha's own work items.
 *
 * This is the native replacement for the Linear Agent session loop: it speaks
 * only the WorkItemProvider interface, so it works with local items, and its
 * `createWorkItemAgentHandler` matches the `onSession` shape the webhook
 * receiver uses (`context -> { summary, prUrl? }`).
 *
 * Dry-run by default; `--apply` mutates the work item and creates the branch.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { queryWorkItems, matchesWorkItemFilter } from './query.js';
import { resolveWorkItemCustomerFilter } from './customers.js';
import {
  WorkItemError,
  branchNameForWorkItem,
  workItemFileStem,
  workItemToMarkdown,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemProvider,
  type WorkItemSort,
  type WorkItemStatus,
} from './types.js';

const execFileAsync = promisify(execFile);

export interface WorkAgentCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WorkAgentCommandRunner = (
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<WorkAgentCommandResult>;

export interface RunWorkItemAgentOptions {
  provider: WorkItemProvider;
  cwd: string;
  /** Specific work item to run; omit to pick the next ready item. */
  itemId?: string;
  /** Filter used when picking the next item. */
  filter?: WorkItemFilter;
  /** Optional revenue ordering for ready items; default remains priority. */
  sort?: WorkItemSort;
  /** Shell command run for the item. */
  command: string;
  base?: string;
  /** Explicit PR number when the command output does not include a URL. */
  pr?: number;
  /** When false (default), only plan and report; nothing is written or run. */
  apply?: boolean;
  actor?: string;
  timeoutMs?: number;
  /** Injectable git runner (branch creation) and shell command runner (tests). */
  runner?: CommandRunner;
  runCommand?: WorkAgentCommandRunner;
  env?: NodeJS.ProcessEnv;
  /** Leave the item in review instead of closing it on success. */
  closeOnSuccess?: boolean;
  /** Skip branch creation (useful for dry runs and command-only sessions). */
  branch?: boolean;
  now?: () => Date;
}

export interface WorkAgentStep {
  step: string;
  detail: string;
  applied: boolean;
}

export interface WorkAgentSessionResult {
  dry_run: boolean;
  picked: boolean;
  work_item?: WorkItem;
  branch?: string;
  base?: string;
  plan_path?: string;
  command: string;
  exit_code?: number;
  pr?: number;
  pr_url?: string;
  summary?: string;
  status?: WorkItemStatus;
  steps: WorkAgentStep[];
  error?: string;
}

const READY_STATUSES: readonly WorkItemStatus[] = ['triage', 'backlog', 'planned'];

function priorityRank(priority: number | undefined): number {
  if (priority === undefined || priority === 0) return 5;
  return priority;
}

/** Pick the first ready item using the explicit sort, or priority then recency. */
export async function pickNextWorkItem(
  provider: WorkItemProvider,
  initialFilter: WorkItemFilter = {},
  sort?: WorkItemSort,
): Promise<WorkItem | undefined> {
  const filter = await resolveWorkItemCustomerFilter(provider, initialFilter);
  const listed = await provider.list({
    ...filter,
    ...(sort ? { sort: sort.field, order: sort.order } : {}),
  });
  const ready = queryWorkItems(listed, {
    ...filter,
    statuses: [...READY_STATUSES],
    ...(sort ? { sort: sort.field, order: sort.order } : { sort: 'priority' as const, order: 'asc' as const }),
  });
  // Preserve priority/recency unless a different order was explicitly requested.
  if (sort) return ready.at(0);
  return [...ready]
    .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    .at(0);
}

export function parsePullRequest(output: string): { pr?: number; prUrl?: string } {
  const urlMatch = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/.exec(output);
  if (urlMatch) return { pr: Number(urlMatch[1]), prUrl: urlMatch[0].replace(/[.,;:!?]+$/, '') };
  const numberMatch = /\bPR\s*#(\d+)\b/i.exec(output);
  if (numberMatch) return { pr: Number(numberMatch[1]) };
  return {};
}

export function workAgentEnv(item: WorkItem, extra: { branch?: string } = {}): NodeJS.ProcessEnv {
  return {
    DIRGHA_WORK_ITEM_ID: item.id,
    DIRGHA_WORK_ITEM_EXTERNAL_ID: item.externalId,
    DIRGHA_WORK_ITEM_TITLE: item.title,
    DIRGHA_WORK_ITEM_STATUS: item.status,
    DIRGHA_WORK_ITEM_PROMPT: workItemToMarkdown(item),
    DIRGHA_WORK_ITEM_ACCEPTANCE: JSON.stringify(item.acceptance),
    DIRGHA_WORK_ITEM_BRANCH: extra.branch ?? '',
    DIRGHA_WORK_ITEM_REPO: item.repo ?? '',
    DIRGHA_WORK_ITEM_CYCLE: item.cycle ?? '',
    DIRGHA_WORK_ITEM_PROJECT: item.project ?? '',
    // Structured JSON avoids interpolating request text into the shell command.
    DIRGHA_WORK_ITEM_CUSTOMER_REQUESTS: JSON.stringify(item.customerRequests ?? []),
    DIRGHA_WORK_ITEM_CUSTOMERS: JSON.stringify(item.customers ?? []),
    DIRGHA_WORK_ITEM_CUSTOMER_REVENUE: item.customerRevenue == null ? '' : String(item.customerRevenue),
    DIRGHA_WORK_ITEM_CUSTOMER_REVENUE_KNOWN: String(item.customerRevenueKnown ?? false),
    DIRGHA_WORK_ITEM_CUSTOMER_REVENUE_TRUNCATED: String(item.customerRequestsTruncated === true),
    DIRGHA_WORK_ITEM_CUSTOMER_CONTEXT_AVAILABLE: String(item.customerRequests !== undefined),
  };
}

async function defaultRunCommand(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<WorkAgentCommandResult> {
  const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
  try {
    const result = await execFileAsync(shell, shellArgs, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs ?? 600_000,
      maxBuffer: 1024 * 1024,
    });
    return { exitCode: 0, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof failure.code === 'number' ? failure.code : 1,
      stdout: String(failure.stdout ?? ''),
      stderr: String(failure.stderr ?? failure.message ?? ''),
    };
  }
}

/** Run one work-item agent session: pick, start, run, link PR, comment, close. */
export async function runWorkItemAgentSession(options: RunWorkItemAgentOptions): Promise<WorkAgentSessionResult> {
  const apply = options.apply === true;
  const runner = options.runner ?? execCommandRunner;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const now = () => (options.now ? options.now() : new Date());
  const steps: WorkAgentStep[] = [];

  let item: WorkItem | undefined;
  if (options.itemId) {
    item = await options.provider.get(options.itemId, { customerContext: true });
    const filter = options.filter
      ? await resolveWorkItemCustomerFilter(options.provider, options.filter)
      : undefined;
    if (filter && !matchesWorkItemFilter(item, filter)) {
      throw new WorkItemError(`Work item '${item.id}' does not match the requested customer/work filters.`);
    }
  } else {
    item = await pickNextWorkItem(options.provider, options.filter, options.sort);
  }
  if (item && options.provider.source === 'linear' && item.customerRequests === undefined) {
    // Selection must not leave the agent with an empty customer projection.
    item = await options.provider.get(item.id, { customerContext: true });
  }
  if (!item) {
    steps.push({ step: 'pick', detail: 'no ready work items', applied: false });
    return { dry_run: !apply, picked: false, command: options.command, steps };
  }
  steps.push({ step: 'pick', detail: `${item.id} [${item.status}] ${item.title}`, applied: false });

  const branch = branchNameForWorkItem(item);
  const base = options.base ?? 'main';
  const planPath = join(options.cwd, '.dirgha', 'work', 'plans', `${workItemFileStem(item.id)}.json`);
  const shouldBranch = options.branch !== false;

  if (apply) {
    const applied: string[] = [];
    try {
      const plan = {
        version: 1 as const,
        work_item: item,
        branch,
        base,
        acceptance: item.acceptance,
        created_at: now().toISOString(),
      };
      await mkdir(dirname(planPath), { recursive: true });
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
      applied.push(`plan written to ${planPath}`);
      steps.push({ step: 'plan', detail: `wrote ${planPath}`, applied: true });
      if (shouldBranch) {
        const created = await runner('git', ['checkout', '-b', branch, base], { cwd: options.cwd });
        if (created.exitCode !== 0) {
          const detail = (created.stderr || created.stdout).trim();
          throw new Error(`git checkout -b ${branch} ${base} failed (exit ${created.exitCode})${detail ? `: ${detail}` : ''}`);
        }
        applied.push(`branch ${branch} created from ${base}`);
        steps.push({ step: 'start', detail: `branch ${branch} from ${base}`, applied: true });
      }
      await options.provider.update(item.id, {
        status: 'in_progress',
        comment: `Dirgha started work on branch \`${branch}\` (base \`${base}\`).`,
      });
      steps.push({ step: 'start', detail: `status in_progress on ${item.id}`, applied: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        dry_run: false,
        picked: true,
        work_item: item,
        branch,
        base,
        plan_path: planPath,
        command: options.command,
        steps,
        status: item.status,
        error: `${message} (applied: ${steps.filter((entry) => entry.applied).map((entry) => entry.step).join(', ') || 'nothing'})`,
      };
    }
  } else {
    steps.push({ step: 'plan', detail: `would write ${planPath}`, applied: false });
    steps.push({ step: 'start', detail: `would create branch ${branch} from ${base} and move ${item.id} to in_progress`, applied: false });
  }

  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), ...workAgentEnv(item, { branch }) };
  if (!apply) {
    steps.push({ step: 'run', detail: `would run: ${options.command}`, applied: false });
    if (options.pr !== undefined) steps.push({ step: 'link', detail: `would link PR #${options.pr}`, applied: false });
    steps.push({ step: 'comment', detail: 'would comment the summary', applied: false });
    if (options.closeOnSuccess !== false) steps.push({ step: 'close', detail: `would close ${item.id} as done`, applied: false });
    return {
      dry_run: true,
      picked: true,
      work_item: item,
      branch,
      base,
      plan_path: planPath,
      command: options.command,
      steps,
      status: item.status,
    };
  }

  let commandResult: WorkAgentCommandResult;
  try {
    commandResult = await runCommand(options.command, {
      cwd: options.cwd,
      env,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    commandResult = { exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
  steps.push({ step: 'run', detail: `exit ${commandResult.exitCode}`, applied: true });

  if (commandResult.exitCode !== 0) {
    const detail = (commandResult.stderr || commandResult.stdout).trim().slice(0, 500);
    const comment = `Dirgha agent command failed (exit ${commandResult.exitCode})${detail ? `: ${detail}` : ''}`;
    await options.provider.comment(item.id, comment);
    steps.push({ step: 'comment', detail: 'failure comment posted', applied: true });
    const current = await options.provider.get(item.id, { customerContext: item.customerRequests !== undefined });
    return {
      dry_run: false,
      picked: true,
      work_item: current,
      branch,
      base,
      plan_path: planPath,
      command: options.command,
      exit_code: commandResult.exitCode,
      steps,
      status: current.status,
      error: comment,
    };
  }

  const parsed = parsePullRequest(commandResult.stdout);
  const pr = options.pr ?? parsed.pr;
  const prUrl = parsed.prUrl;
  let status: WorkItemStatus = 'in_progress';
  if (pr !== undefined) {
    const body = prUrl ? `PR #${pr} linked to ${item.id}: ${prUrl}` : `PR #${pr} linked to ${item.id}.`;
    await options.provider.update(item.id, { status: 'in_review', comment: body });
    status = 'in_review';
    steps.push({ step: 'link', detail: prUrl ?? `PR #${pr}`, applied: true });
  }

  const summary = commandResult.stdout.trim() || `Dirgha finished ${item.id}.`;
  await options.provider.comment(item.id, summary);
  steps.push({ step: 'comment', detail: summary.slice(0, 120), applied: true });

  if (options.closeOnSuccess !== false) {
    if (options.provider.close) {
      await options.provider.close(item.id, { comment: `Dirgha agent closed ${item.id}.` });
    } else {
      await options.provider.update(item.id, { status: 'done', comment: `Dirgha agent closed ${item.id}.` });
    }
    status = 'done';
    steps.push({ step: 'close', detail: `${item.id} -> done`, applied: true });
  }

  const finalItem = await options.provider.get(item.id, { customerContext: item.customerRequests !== undefined });
  return {
    dry_run: false,
    picked: true,
    work_item: finalItem,
    branch,
    base,
    plan_path: planPath,
    command: options.command,
    exit_code: commandResult.exitCode,
    ...(pr !== undefined ? { pr } : {}),
    ...(prUrl ? { pr_url: prUrl } : {}),
    summary,
    status,
    steps,
  };
}

export interface WorkAgentSessionContext {
  sessionId: string;
  action?: string;
  issue?: { identifier?: string; title?: string; description?: string };
  prompt?: string;
}

export interface WorkAgentSessionOutcome {
  summary: string;
  prUrl?: string;
}

export type WorkItemAgentHandler = (context: WorkAgentSessionContext) => Promise<WorkAgentSessionOutcome>;

/**
 * Build an `onSession`-shaped handler that runs the native work-item loop.
 *
 * The webhook receiver can pass this as `onSession`: it resolves the local
 * item named by `context.issue.identifier`, runs the command, links the PR,
 * comments and closes. Dry-run by default (`apply: true` to execute). An
 * unknown identifier is refused unless `pickFallback: true`; only a session
 * without an identifier picks the next ready item.
 */
export function createWorkItemAgentHandler(
  options: Omit<RunWorkItemAgentOptions, 'itemId'> & {
    resolveItem?: (context: WorkAgentSessionContext) => Promise<string | undefined>;
    pickFallback?: boolean;
  },
): WorkItemAgentHandler {
  return async (context) => {
    let itemId: string | undefined;
    if (options.resolveItem) {
      itemId = await options.resolveItem(context);
    } else if (context.issue?.identifier) {
      try {
        const found = await options.provider.get(context.issue.identifier);
        itemId = found.id;
      } catch {
        if (!options.pickFallback) {
          throw new WorkItemError(
            `Work item '${context.issue.identifier}' not found; refusing to pick an unrelated item.`,
          );
        }
        itemId = undefined;
      }
    }
    const result = await runWorkItemAgentSession({ ...options, itemId, apply: options.apply === true });
    if (!result.picked) {
      throw new WorkItemError('No ready work items to pick up.');
    }
    return {
      summary: result.error ?? result.summary ?? `Dirgha finished ${result.work_item?.id ?? 'the work item'}.`,
      ...(result.pr_url ? { prUrl: result.pr_url } : {}),
    };
  };
}
