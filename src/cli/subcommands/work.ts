/**
 * `dirgha work` — tracker-neutral work items for the issue → PR loop.
 *
 * Subcommands:
 *   dirgha work list [--provider local|linear|github] [--repo owner/name]
 *                    [--status <status>] [--limit N] [--json]
 *   dirgha work show <id> [--provider ...] [--repo ...] [--json]
 *   dirgha work new --title <title> [--description <text>] [--team <key>]
 *                   [--provider ...] [--repo ...] [--json]
 *   dirgha work start <id> [--base main] [--out <plan.json>] [--apply] [--json]
 *   dirgha work link <id> --pr <number> [--apply] [--json]
 *   dirgha work comment <id> --message <text> [--json]
 *   dirgha work providers [--json]
 *
 * `start` and `link` are dry-run by default: they print the branch/plan or
 * the comment they would write and touch nothing until `--apply` is passed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import {
  WORK_ITEM_STATUSES,
  branchNameForWorkItem,
  createWorkItemProvider,
  providerForRef,
  workItemFileStem,
  workItemToMarkdown,
  type WorkItem,
  type WorkItemSource,
  type WorkItemStatus,
} from '../../work/index.js';

const HELP = `Usage: dirgha work <command> [options]

Tracker-neutral work items for the issue -> PR loop. Providers: local
(.dirgha/work/items.json), linear (GraphQL; LINEAR_API_KEY), github (gh CLI;
--repo owner/name).

Commands:
  list [--provider local|linear|github] [--repo owner/name] [--status <s>]
       [--limit N] [--json]
  show <id> [--provider ...] [--repo ...] [--json]
  new --title <title> [--description <text>] [--team <key>] [--project <name>]
      [--label <a,b>] [--priority <n>] [--provider ...] [--repo ...] [--json]
  start <id> [--provider ...] [--repo ...] [--base main] [--out <plan.json>]
        [--apply] [--json]
      Resolve the work item, extract acceptance criteria, compute the branch
      name and write a plan artifact. Dry-run by default; --apply creates the
      branch and moves the item to in_progress.
  link <id> --pr <number> [--provider ...] [--repo ...] [--apply] [--json]
      Comment the PR link on the work item and move it to in_review.
      Dry-run by default; --apply writes to the provider.
  comment <id> --message <text> [--provider ...] [--repo ...] [--json]
  providers [--json]

Options:
  --provider <source>   local | linear | github (default: inferred from the id
                        prefix, else local)
  --repo <owner/name>   GitHub repository (github provider)
  --status <status>     ${WORK_ITEM_STATUSES.join(' | ')}
  --json                Machine-readable output.
  --help, -h            Show this help.
`;

const SOURCES: readonly WorkItemSource[] = ['local', 'linear', 'github'];

function asSource(value: string | boolean | undefined): WorkItemSource | undefined {
  if (typeof value !== 'string') return undefined;
  if (!SOURCES.includes(value as WorkItemSource)) {
    throw new Error(`Unknown provider '${value}'. Use local, linear or github.`);
  }
  return value as WorkItemSource;
}

function asStatus(value: string | boolean | undefined): WorkItemStatus | undefined {
  if (typeof value !== 'string') return undefined;
  if (!WORK_ITEM_STATUSES.includes(value as WorkItemStatus)) {
    throw new Error(`Unknown status '${value}'. Use ${WORK_ITEM_STATUSES.join(', ')}.`);
  }
  return value as WorkItemStatus;
}

function printItem(item: WorkItem): void {
  stdout.write(`${item.id}  [${item.status}]  ${item.title}\n`);
  if (item.url) stdout.write(`  ${item.url}\n`);
}

export interface WorkCliDeps {
  runner?: CommandRunner;
  /** Injectable provider factory for tests. */
  createProvider?: typeof createWorkItemProvider;
}

export function createWorkSubcommand(deps: WorkCliDeps = {}): Subcommand {
  const runner = deps.runner ?? execCommandRunner;
  const makeProvider = deps.createProvider ?? createWorkItemProvider;

  async function runList(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({
      source,
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const limit = typeof flags.limit === 'string' ? Number(flags.limit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer.');
    }
    const items = await provider.list({ limit, status: asStatus(flags.status) });
    if (flags.json) {
      stdout.write(`${JSON.stringify({ provider: source, items }, null, 2)}\n`);
    } else if (items.length === 0) {
      stdout.write(`No work items in ${source}.\n`);
    } else {
      for (const item of items) printItem(item);
    }
    return 0;
  }

  async function runShow(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work show requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const item = await provider.get(id);
    if (flags.json) stdout.write(`${JSON.stringify(item, null, 2)}\n`);
    else stdout.write(workItemToMarkdown(item));
    return 0;
  }

  async function runNew(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const title = typeof flags.title === 'string' ? flags.title : '';
    if (!title.trim()) throw new Error('work new requires --title <title>.');
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({
      source,
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const item = await provider.create({
      title,
      description: typeof flags.description === 'string' ? flags.description : undefined,
      team: typeof flags.team === 'string' ? flags.team : undefined,
      project: typeof flags.project === 'string' ? flags.project : undefined,
      labels: typeof flags.label === 'string' ? flags.label.split(',').map((entry) => entry.trim()).filter(Boolean) : undefined,
      priority: typeof flags.priority === 'string' ? Number(flags.priority) : undefined,
    });
    if (flags.json) stdout.write(`${JSON.stringify(item, null, 2)}\n`);
    else stdout.write(`Created ${item.id}: ${item.title}\n`);
    return 0;
  }

  async function runStart(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work start requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const item = await provider.get(id);
    const base = typeof flags.base === 'string' ? flags.base : 'main';
    const branch = branchNameForWorkItem(item);
    const plan = {
      version: 1 as const,
      work_item: item,
      branch,
      base,
      acceptance: item.acceptance,
      created_at: new Date().toISOString(),
    };
    const planPath =
      typeof flags.out === 'string'
        ? flags.out
        : join(cwd, '.dirgha', 'work', 'plans', `${workItemFileStem(item.id)}.json`);
    const apply = flags.apply === true;
    if (apply) {
      const applied: string[] = [];
      try {
        await mkdir(dirname(planPath), { recursive: true });
        await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
        applied.push(`plan written to ${planPath}`);
        const created = await runner('git', ['checkout', '-b', branch, base], { cwd });
        if (created.exitCode !== 0) {
          const detail = (created.stderr || created.stdout).trim();
          throw new Error(`git checkout -b ${branch} ${base} failed (exit ${created.exitCode})${detail ? `: ${detail}` : ''}`);
        }
        applied.push(`branch ${branch} created from ${base}`);
        await provider.update(id, {
          status: 'in_progress',
          comment: `Dirgha started work on branch \`${branch}\` (base \`${base}\`).`,
        });
        applied.push('tracker updated to in_progress');
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} (applied: ${applied.join('; ') || 'nothing'})`,
        );
      }
    }
    const result = {
      dry_run: !apply,
      work_item: item.id,
      branch,
      base,
      plan_path: planPath,
      acceptance: item.acceptance,
      plan,
    };
    if (flags.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      stdout.write(`${apply ? 'Started' : 'Would start'} ${item.id} on branch ${branch} (base ${base})\n`);
      if (item.acceptance.length > 0) {
        stdout.write('Acceptance criteria:\n');
        for (const entry of item.acceptance) stdout.write(`  - ${entry}\n`);
      }
      stdout.write(`Plan: ${planPath}${apply ? '' : ' (dry run; pass --apply to write and create the branch)'}\n`);
    }
    return 0;
  }

  async function runLink(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work link requires a work item id.');
    const pr = typeof flags.pr === 'string' ? flags.pr : '';
    if (!/^\d+$/.test(pr)) throw new Error('work link requires --pr <number>.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const item = await provider.get(id);
    const body = `PR #${pr} linked to ${item.id}.`;
    const apply = flags.apply === true;
    if (apply) {
      await provider.update(id, { status: 'in_review', comment: body });
    }
    const result = { dry_run: !apply, work_item: item.id, pr: Number(pr), status: 'in_review', comment: body };
    if (flags.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else stdout.write(`${apply ? 'Linked' : 'Would link'} ${item.id} to PR #${pr}${apply ? '' : ' (dry run; pass --apply to write)'}\n`);
    return 0;
  }

  async function runComment(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work comment requires a work item id.');
    const message = typeof flags.message === 'string' ? flags.message : '';
    if (!message.trim()) throw new Error('work comment requires --message <text>.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    await provider.comment(id, message);
    if (flags.json) stdout.write(`${JSON.stringify({ work_item: id, commented: true }, null, 2)}\n`);
    else stdout.write(`Commented on ${id}.\n`);
    return 0;
  }

  function runProviders(flags: Record<string, string | boolean>): number {
    const providers = [
      { source: 'local', configured: true, detail: '.dirgha/work/items.json' },
      {
        source: 'linear',
        configured: Boolean(process.env.DIRGHA_LINEAR_API_KEY ?? process.env.LINEAR_API_KEY ?? process.env.DIRGHA_LINEAR_ACCESS_TOKEN),
        detail: 'LINEAR_API_KEY or DIRGHA_LINEAR_API_KEY',
      },
      {
        source: 'github',
        configured: Boolean(process.env.DIRGHA_WORK_REPO ?? process.env.GITHUB_REPO),
        detail: '--repo owner/name or DIRGHA_WORK_REPO',
      },
    ];
    if (flags.json) stdout.write(`${JSON.stringify({ providers }, null, 2)}\n`);
    else for (const provider of providers) stdout.write(`${provider.source}: ${provider.configured ? 'configured' : 'not configured'} (${provider.detail})\n`);
    return 0;
  }

  return {
    name: 'work',
    description: 'Tracker-neutral work items for the issue -> PR loop',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if (flags.help === true || flags.h === true || positionals.length === 0) {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 1 : 0;
      }
      const sub = positionals[0];
      try {
        switch (sub) {
          case 'list':
            return await runList(flags, cwd);
          case 'show':
            return await runShow(positionals.slice(1), flags, cwd);
          case 'new':
            return await runNew(flags, cwd);
          case 'start':
            return await runStart(positionals.slice(1), flags, cwd);
          case 'link':
            return await runLink(positionals.slice(1), flags, cwd);
          case 'comment':
            return await runComment(positionals.slice(1), flags, cwd);
          case 'providers':
            return runProviders(flags);
          default:
            stderr.write(`Unknown work command '${sub}'. Run 'dirgha work --help'.\n`);
            return 1;
        }
      } catch (error) {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    },
  };
}

export const workSubcommand: Subcommand = createWorkSubcommand();
