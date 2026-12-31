/**
 * `dirgha work` — the native, local-first work tracker for the issue → PR loop.
 *
 * Subcommands:
 *   dirgha work list [--provider local|linear|github] [--repo owner/name]
 *                    [--status <s>] [--query <text>] [--label <a,b>]
 *                    [--assignee <who>] [--priority <n>] [--project <name>]
 *                    [--cycle <id|name>] [--team <key>] [--sort <field>]
 *                    [--order asc|desc] [--limit N] [--view <name>] [--json]
 *   dirgha work show <id> [--provider ...] [--repo ...] [--json]
 *   dirgha work new --title <title> [--description <text>] [--team <key>]
 *                   [--project <name>] [--label <a,b>] [--priority <n>]
 *                   [--assignee <who>] [--cycle <id|name>] [--parent <id>]
 *                   [--estimate <n>] [--status <s>] [--provider ...] [--json]
 *   dirgha work update <id> [--status <s>] [--priority <n>] [--assignee <who>]
 *                   [--label <a,b>] [--add-label <a,b>] [--remove-label <a,b>]
 *                   [--project <name>] [--cycle <id|name|none>] [--parent <id|none>]
 *                   [--estimate <n|none>] [--title <t>] [--description <d>]
 *                   [--message <text>] [--json]
 *   dirgha work start <id> [--base main] [--out <plan.json>] [--apply] [--json]
 *   dirgha work link <id> --pr <number> [--apply] [--json]
 *   dirgha work sync [<id>] --pr <number> [--repo owner/name]
 *                   [--rule <base>:<status>] [--apply] [--json]
 *   dirgha work sync --issues [--direction one-way|two-way] [--repo owner/name]
 *                   [--limit N] [--apply] [--json]
 *   dirgha work comment <id> --message <text> [--json]
 *   dirgha work close <id> [--message <text>] [--json]
 *   dirgha work relate <id> <blocks|blocked_by|related|duplicate> <other>
 *                   [--remove] [--json]
 *   dirgha work cycle <create|list|current|show|close|add> ...
 *   dirgha work project <create|list|show|update> ...
 *   dirgha work view <save|list|show|run|delete> ...
 *   dirgha work board [filters] [--tui] [--json]
 *   dirgha work tui [filters]
 *   dirgha work search <query> [filters] [--json]
 *   dirgha work activity [<id>] [--limit N] [--json]
 *   dirgha work metrics [--since <ISO date>] [--receipts <file|dir>]... [--json]
 *   dirgha work next [filters] [--json]
 *   dirgha work agent [<id>] --command <cmd> [--base main] [--pr <n>]
 *                   [--apply] [--keep-open] [--no-branch] [--json]
 *   dirgha work providers [--json]
 *
 * `start`, `link`, `agent` and `sync` are dry-run by default: they print what
 * they would do and touch nothing until `--apply` is passed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import { EvidenceLedger, evidenceLedgerPath } from '../../evidence/index.js';
import { getOrCreateAuditKeyPair } from '../../gateway/audit/audit-keypair.js';
import type { Decision } from '../../modules/decisions.js';
import {
  WORK_DECISION_VALUES,
  PROJECT_STATUSES,
  WORK_ITEM_STATUSES,
  WORK_SORT_FIELDS,
  boardToJson,
  branchNameForWorkItem,
  buildBoard,
  buildSubmitPlan,
  collectWorkMetrics,
  createWorkItemProvider,
  defaultOrderForSort,
  loadSyncRules,
  normalizeGitHubPr,
  parseIntegerFlag,
  parseListFlag,
  parseRuleFlag,
  pickNextWorkItem,
  planCancelLinkedPrs,
  planPrReviewState,
  planPrStatusSync,
  projectProgress,
  providerForRef,
  listWorkDecisions,
  matchesRelease,
  parseReleaseRefs,
  recordWorkDecision,
  verifyWorkDecisions,
  workDecisionSummary,
  queryWorkItems,
  renderBoard,
  renderWorkMetrics,
  runWorkItemAgentSession,
  runWorkTui,
  syncGithubIssues,
  workItemFileStem,
  workItemToMarkdown,
  type WorkAgentCommandRunner,
  type WorkCycle,
  type WorkDecisionKey,
  type WorkDecisionVerification,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemProvider,
  type WorkItemSort,
  type WorkItemSortField,
  type WorkItemSource,
  type WorkItemStatus,
  type WorkItemUpdateInput,
  type WorkProject,
  type WorkRelationType,
  type WorkRelease,
} from '../../work/index.js';

const HELP = `Usage: dirgha work <command> [options]

Native, local-first work items for the issue -> PR loop. The local provider
stores everything under .dirgha/work/ (items, cycles, projects, views,
activity) with no external service. Optional providers: linear (GraphQL;
LINEAR_API_KEY), github (gh CLI; --repo owner/name).

Commands:
  list [filters] [--sort <field>] [--order asc|desc] [--limit N] [--view <name>]
       [--provider local|linear|github] [--repo owner/name] [--json]
      Filters: --status <s[,s]> --query <text> --label <a,b> --assignee <who>
               --priority <n> --project <name> --cycle <id|name> --team <key>
               --parent <id>
  show <id> [--provider ...] [--repo ...] [--json]
  new --title <title> [--description <text>] [--team <key>] [--project <name>]
      [--label <a,b>] [--priority <n>] [--assignee <who>] [--cycle <id|name>]
      [--parent <id>] [--estimate <n>] [--status <s>] [--provider ...] [--json]
  update <id> [--status <s>] [--priority <n>] [--assignee <who>]
      [--label <a,b>] [--add-label <a,b>] [--remove-label <a,b>]
      [--project <name>] [--cycle <id|name|none>] [--parent <id|none>]
      [--estimate <n|none>] [--title <t>] [--description <d>]
      [--message <text>] [--json]
  start <id> [--provider ...] [--repo ...] [--base main] [--out <plan.json>]
        [--apply] [--json]
      Resolve the work item, extract acceptance criteria, compute the branch
      name and write a plan artifact. Dry-run by default; --apply creates the
      branch and moves the item to in_progress.
  link <id> --pr <number> [--provider ...] [--repo ...] [--apply] [--json]
      Comment the PR link on the work item and move it to in_review.
      Dry-run by default; --apply writes to the provider.
  sync [<id>] --pr <number> [--repo owner/name] [--rule <base>:<status>]
       [--apply] [--json]
      Sync a work item from its GitHub PR: draft -> in_progress, open/approved
      -> in_review, merged -> the base-branch rule (default main -> done,
      staging -> in_review; override with --rule or
      .dirgha/work/sync-rules.json), closed unmerged -> keep status and record
      the closure once unless --rule closed:<status>. Records the review
      decision, checks summary and preview URL, and plans closing linked open
      PRs when the item is canceled. --rule is PR-only. Dry-run by default;
      --apply writes.
  sync --issues [--direction one-way|two-way] [--repo owner/name] [--limit N]
       [--apply] [--json]
      Pull GitHub issues (gh issue list) into .dirgha/work/items.json keyed by
      externalId/source github; two-way also pushes local status, label and
      comment changes back with gh issue edit/comment/close. --rule is not
      accepted here. Dry-run by default; --apply writes.
  submit <id> [--branch <name>] [--base <branch>] [--head-sha <sha>]
         [--pr <number>] [--pr-url <url>] [--session <id>]
         [--provider ...] [--repo ...] [--apply] [--json]
      Build the explicit submit plan (commit/push/open-or-update PR, Fixes
      <id>, externalUrls, status sync, digest-bound response activity).
      Dry-run by default; --apply syncs status/link on the provider and
      preserves terminal or human-edited statuses.
  comment <id> --message <text> [--provider ...] [--repo ...] [--json]
  decide <id> --decision allow|deny|indeterminate|escalate --reason-code <code>
         [--rationale <text>] [--proposed-action <text>] [--actor <name>]
         [--action-id <id>] [--provider ...] [--repo ...]
         [--key <private.pem> --key-id <id>] [--json]
      Record a signed, offline-verifiable work decision receipt
      (dirgha.decision-receipt/1) in the workspace evidence ledger. Uses the
      workspace audit key (created on first use) unless --key and --key-id
      are supplied. Receipt ids are deterministic per (action id, item,
      decision, reason code), so repeating the same decision is rejected by
      the ledger; pass --action-id to record a distinct decision action.
  decisions [--item <id>] [--decision <d>] [--verify]
            [--public-key <public.pem>] [--json]
      List recorded work decisions; --item accepts the bare (local-1) or
      provider-prefixed (local:local-1) id. --verify checks every receipt
      against --public-key (or the workspace audit key) and exits 1 on any
      failure.
  close <id> [--message <text>] [--provider ...] [--json]
  relate <id> <blocks|blocked_by|related|duplicate> <other> [--remove] [--json]
  release list [--provider local|linear] [--release-pipeline <id|name>] [--release-stage <id|name|type>]
  release show <release> [--provider local|linear] [--json]
  release create --name <name> --release-pipeline <name> [--release-version <v>]
          [--target-date YYYY-MM-DD] [--apply] [--json]
  release link|unlink <issue> --release <release> [--apply] [--json]
  release start|complete|cancel <release> [--no-rollover] [--next-release <name>] [--apply]
      Local scheduled releases only. Completion moves open issues to a successor
      by default; done/canceled issues stay on the completed release.
      release link/unlink/start/complete/cancel are dry-run by default.
  cycle create [--name <name>] [--start <iso>] [--end <iso>] [--json]
  cycle list|current|show <id|name>|close <id|name>|add <item> --cycle <id|name>
  project create --name <name> [--description <d>] [--lead <who>]
          [--status planned|started|paused|completed|canceled]
          [--target-date <iso>] [--json]
  project list|show <id|name>|update <id|name> ...
  view save <name> [filters] [--sort <field>] [--order asc|desc] [--json]
  view list|show <name>|run <name> [--limit N]|delete <name>
  board [filters] [--sort <field>] [--order asc|desc] [--tui] [--json]
  tui [filters]
      Keyboard-first board: j/k move, h/l column, Enter detail, s status,
      c comment, / search, ? help, q quit.
  search <query> [filters] [--json]
  activity [<id>] [--limit N] [--json]
  metrics [--since <ISO date>] [--receipts <file|dir>]... [--json]
      Loop metrics from local work items, activity and signed receipts
      (workspace evidence ledger, .dirgha/receipts/*.json and any --receipts
      files or directories): issue-to-PR time, PR cycle time, receipt
      coverage, findings fixed, cost per merged PR, weekly throughput and
      current WIP.
  next [filters] [--json]
      Pick the next ready item (urgent first, then most recently updated).
  agent [<id>] --command <cmd> [--base main] [--pr <n>] [--apply]
        [--keep-open] [--no-branch] [--json]
      Pick an item (or use <id>), start it, run the command with
      DIRGHA_WORK_ITEM_* env vars, link a PR URL found in stdout, comment the
      summary and close it. Dry-run by default; --apply executes.
  providers [--json]

Options:
  --provider <source>   local | linear | github (default: inferred from the id
                        prefix, else local)
  --repo <owner/name>   GitHub repository (github provider)
  --status <status>     ${WORK_ITEM_STATUSES.join(' | ')}
  --sort <field>        ${WORK_SORT_FIELDS.join(' | ')}
  --order <order>       asc | desc
  --since <iso>         Reporting window start for work metrics (ISO date).
  --receipts <path>     Signed receipt JSON file or directory for work metrics
                        (repeatable; .dirgha/receipts and the workspace
                        evidence ledger are read automatically).
  --json                Machine-readable output.
  --help, -h            Show this help.
`;

const WORK_RELEASE_VALUE_FLAGS = ['release', 'release-pipeline', 'release-stage', 'release-version', 'next-release'];

/** Parse repeatable work-only flags without weakening the global unknown-flag contract. */
function parseWorkFlags(argv: readonly string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const retained: string[] = [];
  const releaseArgs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') {
      retained.push(...argv.slice(index));
      break;
    }
    const key = arg.startsWith('--') ? arg.slice(2).split('=', 1)[0]! : '';
    if (WORK_RELEASE_VALUE_FLAGS.includes(key)) {
      releaseArgs.push(arg);
      const next = argv[index + 1];
      if (!arg.includes('=') && next !== undefined && !next.startsWith('-')) releaseArgs.push(argv[++index]!);
    } else if (key === 'clear-releases' || key === 'no-rollover') {
      releaseArgs.push(arg);
    } else {
      retained.push(arg);
    }
  }
  const parsed = parseFlags(retained);
  const releaseFlags = parseFlags(releaseArgs);
  return {
    ...parsed,
    flags: {
      ...parsed.flags,
      ...releaseFlags.flags,
      ...(releaseArgs.some((arg) => arg === '--release' || arg.startsWith('--release=')) && repeatedFlagValues(argv, 'release').length > 0
        ? { release: parseReleaseRefs(repeatedFlagValues(argv, 'release').join(',')).join(',') }
        : {}),
    },
  };
}

const SOURCES: readonly WorkItemSource[] = ['local', 'linear', 'github'];
const RELATION_TYPES: readonly WorkRelationType[] = ['blocks', 'blocked_by', 'related', 'duplicate'];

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

function asSortField(value: string | boolean | undefined): WorkItemSortField | undefined {
  if (typeof value !== 'string') return undefined;
  if (!WORK_SORT_FIELDS.includes(value as WorkItemSortField)) {
    throw new Error(`Unknown sort field '${value}'. Use ${WORK_SORT_FIELDS.join(', ')}.`);
  }
  return value as WorkItemSortField;
}

function asOrder(value: string | boolean | undefined): 'asc' | 'desc' | undefined {
  if (typeof value !== 'string') return undefined;
  if (value !== 'asc' && value !== 'desc') throw new Error(`Unknown order '${value}'. Use asc or desc.`);
  return value;
}

function asRelationType(value: string): WorkRelationType {
  if (!RELATION_TYPES.includes(value as WorkRelationType)) {
    throw new Error(`Unknown relation type '${value}'. Use ${RELATION_TYPES.join(', ')}.`);
  }
  return value as WorkRelationType;
}

function asProjectStatus(value: string | boolean | undefined): WorkProject['status'] | undefined {
  if (typeof value !== 'string') return undefined;
  if (!PROJECT_STATUSES.includes(value as WorkProject['status'])) {
    throw new Error(`Unknown project status '${value}'. Use ${PROJECT_STATUSES.join(', ')}.`);
  }
  return value as WorkProject['status'];
}

function parsedReleaseValues(argv: readonly string[]): string[] {
  return repeatedFlagValues(argv, 'release').flatMap((value) => parseReleaseRefs(value));
}

/** Collect every value for a repeatable value flag (`--name v`, `--name=v`). */
function repeatedFlagValues(argv: readonly string[], name: string): string[] {
  const values: string[] = [];
  const exact = `--${name}`;
  const prefix = `--${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') break;
    if (arg === exact) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        values.push(next);
        index += 1;
      }
    } else if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (value.trim() !== '') values.push(value);
    }
  }
  return values;
}

function buildFilter(flags: Record<string, string | boolean>): WorkItemFilter {
  const filter: WorkItemFilter = {};
  if (typeof flags.status === 'string') {
    const statuses = flags.status
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (statuses.length === 1) filter.status = asStatus(statuses[0]);
    else if (statuses.length > 1) filter.statuses = statuses.map((entry) => asStatus(entry)!);
  }
  const query =
    typeof flags.query === 'string' ? flags.query : typeof flags.search === 'string' ? flags.search : undefined;
  if (query !== undefined) filter.query = query;
  const labels = parseListFlag(flags.label);
  if (labels) filter.labels = labels;
  if (typeof flags.assignee === 'string') filter.assignee = flags.assignee;
  const priority = parseIntegerFlag('priority', flags.priority);
  if (priority !== undefined) filter.priority = priority;
  if (typeof flags.project === 'string') filter.project = flags.project;
  if (typeof flags.cycle === 'string') filter.cycle = flags.cycle;
  if (typeof flags.release === 'string') filter.release = flags.release;
  if (typeof flags['release-pipeline'] === 'string') filter.releasePipeline = flags['release-pipeline'];
  if (typeof flags['release-stage'] === 'string') filter.releaseStage = flags['release-stage'];
  if (typeof flags.team === 'string') filter.team = flags.team;
  if (typeof flags.parent === 'string') filter.parent = flags.parent;
  if (typeof flags.repo === 'string') filter.repo = flags.repo;
  return filter;
}

function buildSort(flags: Record<string, string | boolean>): WorkItemSort | undefined {
  const field = asSortField(flags.sort);
  const order = asOrder(flags.order);
  if (!field && !order) return undefined;
  const resolvedField = field ?? 'priority';
  return { field: resolvedField, order: order ?? defaultOrderForSort(resolvedField) };
}

function printItem(item: WorkItem): void {
  stdout.write(`${item.id}  [${item.status}]  ${item.title}\n`);
  if (item.url) stdout.write(`  ${item.url}\n`);
}

function printCycle(cycle: WorkCycle): void {
  const range = cycle.startDate || cycle.endDate ? `  ${cycle.startDate ?? '?'}..${cycle.endDate ?? '?'}` : '';
  stdout.write(`${cycle.id}  ${cycle.name}  [${cycle.status}]${range}\n`);
}

function printProject(project: WorkProject, progress?: ReturnType<typeof projectProgress>): void {
  const suffix = progress ? `  ${progress.percent}% (${progress.done}/${progress.total})` : '';
  stdout.write(`${project.id}  ${project.name}  [${project.status}]${suffix}\n`);
  if (project.lead) stdout.write(`  lead: ${project.lead}\n`);
  if (project.targetDate) stdout.write(`  target: ${project.targetDate}\n`);
  if (project.description) stdout.write(`  ${project.description}\n`);
}

function requireLocal(provider: WorkItemProvider, feature: string): void {
  if (provider.source !== 'local') {
    throw new Error(`work ${feature} is only supported by the local provider (got '${provider.source}').`);
  }
}

export interface WorkCliDeps {
  runner?: CommandRunner;
  /** Injectable shell command runner for `work agent` tests. */
  runCommand?: WorkAgentCommandRunner;
  /** Injectable provider factory for tests. */
  createProvider?: typeof createWorkItemProvider;
  /** Injectable clock for deterministic `work metrics` windows in tests. */
  now?: () => Date;
}

export function createWorkSubcommand(deps: WorkCliDeps = {}): Subcommand {
  const runner = deps.runner ?? execCommandRunner;
  const makeProvider = deps.createProvider ?? createWorkItemProvider;

  function providerOptions(flags: Record<string, string | boolean>, cwd: string) {
    return {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    };
  }

  async function listProviderItems(
    provider: WorkItemProvider,
    source: WorkItemSource,
    filter: WorkItemFilter,
    sort: WorkItemSort | undefined,
    limit: number | undefined,
  ): Promise<WorkItem[]> {
    const requiresReleases = filter.release !== undefined || filter.releasePipeline !== undefined || filter.releaseStage !== undefined;
    if (requiresReleases && !provider.listReleases) {
      throw new Error(`Provider '${source}' does not support release-pipeline filters.`);
    }
    if (source === 'local' || requiresReleases) {
      return provider.list({
        ...filter,
        ...(sort ? { sort: sort.field, order: sort.order } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }
    // Linear and GitHub only apply status/limit server-side; filter, sort and
    // limit locally so the new flags never silently return unfiltered items.
    const items = await provider.list({ status: filter.status });
    return queryWorkItems(items, {
      ...filter,
      ...(sort ? { sort: sort.field, order: sort.order } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  async function runList(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const limit = parseIntegerFlag('limit', flags.limit);
    if (limit !== undefined && limit < 1) {
      throw new Error('--limit must be a positive integer.');
    }
    const filter = buildFilter(flags);
    const sort = buildSort(flags);
    let items: WorkItem[];
    const viewName = typeof flags.view === 'string' ? flags.view : undefined;
    if (viewName) {
      if (!provider.runView) throw new Error(`Provider '${source}' does not support saved views.`);
      items = await provider.runView(viewName, { limit });
    } else {
      items = await listProviderItems(provider, source, filter, sort, limit);
    }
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
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const item = await provider.get(id);
    const activity = provider.listActivity ? await provider.listActivity({ item: item.id }) : [];
    const children = provider.source === 'local' ? await provider.list({ parent: item.id }) : [];
    if (flags.json) stdout.write(`${JSON.stringify({ ...item, activity, children }, null, 2)}\n`);
    else stdout.write(workItemToMarkdown(item, { activity, children }));
    return 0;
  }

  async function runNew(flags: Record<string, string | boolean>, cwd: string, releaseRefs: string[]): Promise<number> {
    const title = typeof flags.title === 'string' ? flags.title : '';
    if (!title.trim()) throw new Error('work new requires --title <title>.');
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const item = await provider.create({
      title,
      description: typeof flags.description === 'string' ? flags.description : undefined,
      team: typeof flags.team === 'string' ? flags.team : undefined,
      project: typeof flags.project === 'string' ? flags.project : undefined,
      labels: parseListFlag(flags.label),
      priority: parseIntegerFlag('priority', flags.priority),
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      assignee: typeof flags.assignee === 'string' ? flags.assignee : undefined,
      cycle: typeof flags.cycle === 'string' ? flags.cycle : undefined,
      parent: typeof flags.parent === 'string' ? flags.parent : undefined,
      estimate: parseIntegerFlag('estimate', flags.estimate),
      status: asStatus(flags.status),
      ...(flags.release !== undefined ? { releases: releaseRefs } : {}),
    });
    if (flags.json) stdout.write(`${JSON.stringify(item, null, 2)}\n`);
    else stdout.write(`Created ${item.id}: ${item.title}\n`);
    return 0;
  }

  async function runUpdate(positionals: string[], flags: Record<string, string | boolean>, cwd: string, releaseRefs: string[]): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work update requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const current = await provider.get(id);
    const input: WorkItemUpdateInput = {};
    if (typeof flags.title === 'string') input.title = flags.title;
    if (typeof flags.description === 'string') input.description = flags.description;
    if (typeof flags.status === 'string') input.status = asStatus(flags.status);
    if (typeof flags.priority === 'string') input.priority = parseIntegerFlag('priority', flags.priority);
    if (typeof flags.assignee === 'string') input.assignee = flags.assignee;
    if (typeof flags.project === 'string') input.project = flags.project;
    if (typeof flags.team === 'string') input.team = flags.team;
    if (typeof flags.cycle === 'string') input.cycle = flags.cycle === 'none' ? null : flags.cycle;
    if (flags['clear-cycle'] === true) input.cycle = null;
    if (typeof flags.parent === 'string') input.parent = flags.parent === 'none' ? null : flags.parent;
    if (flags['clear-parent'] === true) input.parent = null;
    if (typeof flags.estimate === 'string') {
      input.estimate = flags.estimate === 'none' ? null : parseIntegerFlag('estimate', flags.estimate);
    }
    if (flags['clear-estimate'] === true) input.estimate = null;
    if (typeof flags.repo === 'string') input.repo = flags.repo;
    const labelsFlag = parseListFlag(flags.label);
    const addLabels = parseListFlag(flags['add-label']);
    const removeLabels = parseListFlag(flags['remove-label']);
    if (labelsFlag) {
      input.labels = labelsFlag;
    } else if (addLabels || removeLabels) {
      let labels = [...current.labels];
      for (const label of addLabels ?? []) {
        if (!labels.some((entry) => entry.toLowerCase() === label.toLowerCase())) labels.push(label);
      }
      for (const label of removeLabels ?? []) {
        labels = labels.filter((entry) => entry.toLowerCase() !== label.toLowerCase());
      }
      input.labels = labels;
    }
    const message =
      typeof flags.message === 'string'
        ? flags.message
        : typeof flags.comment === 'string'
          ? flags.comment
          : undefined;
    if (message !== undefined) input.comment = message;
    if (flags['clear-releases'] === true && flags.release !== undefined) {
      throw new Error('--clear-releases and --release cannot be combined.');
    }
    if (flags['clear-releases'] === true) input.releases = [];
    if (flags.release !== undefined) input.releases = releaseRefs;
    if (Object.keys(input).length === 0) throw new Error('work update requires at least one field to change.');
    const updated = await provider.update(id, input);
    if (flags.json) stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    else stdout.write(`Updated ${updated.id} [${updated.status}] ${updated.title}\n`);
    return 0;
  }

  async function runStart(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work start requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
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
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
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

  async function runRelease(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const action = positionals[0] ?? 'list';
    const ref = positionals[1];
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const requiredRelease = (value: string | undefined) => {
      if (!value) throw new Error(`work release ${action} requires a release ID/name.`);
      if (!provider.getRelease) throw new Error(`Provider '${source}' does not support release-pipeline links.`);
      return provider.getRelease(value);
    };
    const output = (value: unknown, text: string) => {
      stdout.write(flags.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
      return 0;
    };

    if (action === 'list') {
      if (!provider.listReleases) throw new Error(`Provider '${source}' does not support release pipelines.`);
      const cycleRef = typeof flags.cycle === 'string' ? flags.cycle : undefined;
      const availableReleases = await provider.listReleases({
        pipeline: typeof flags['release-pipeline'] === 'string' ? flags['release-pipeline'] : undefined,
        stage: typeof flags['release-stage'] === 'string' ? flags['release-stage'] : undefined,
      });
      const releaseFilter = typeof flags.release === 'string' ? flags.release : undefined;
      const releases = releaseFilter !== undefined
        ? availableReleases.filter((release) => parseReleaseRefs(releaseFilter).some((ref) => matchesRelease(release, ref)))
        : cycleRef ? availableReleases.filter((release) => matchesRelease(release, cycleRef)) : availableReleases;
      if (flags.json) return output({ provider: source, releases }, '');
      if (releases.length === 0) return output(undefined, 'No releases.');
      for (const release of releases) {
        stdout.write(
          `${release.id}  ${release.pipeline.name}/${release.name}  [${release.pipeline.type}/${release.stage.name}]${release.targetDate ? ` target=${release.targetDate}` : ''}\n`,
        );
        if (release.url) stdout.write(`  ${release.url}\n`);
      }
      return 0;
    }

    if (action === 'show') {
      const release = await requiredRelease(ref);
      const items = await provider.list({ release: release.id });
      if (flags.json) return output({ release, items }, '');
      stdout.write(
        `${release.id} ${release.pipeline.name}/${release.name}\n` +
          `Pipeline: ${release.pipeline.id} (${release.pipeline.type})\nStage: ${release.stage.name} (${release.stage.type})\n`,
      );
      for (const [label, value] of Object.entries({
        version: release.version,
        target: release.targetDate,
        url: release.url,
        started: release.startAt,
        completed: release.completedAt,
        canceled: release.canceledAt,
      })) {
        if (value) stdout.write(`${label}: ${value}\n`);
      }
      stdout.write(`Issues: ${items.length}\n`);
      for (const item of items) printItem(item);
      return 0;
    }

    if (action === 'link' || action === 'unlink') {
      if (!ref) throw new Error(`work release ${action} requires a work item ID.`);
      const releaseRefs = parseReleaseRefs(typeof flags.release === 'string' ? flags.release : (positionals[2] ?? ''));
      if (releaseRefs.length === 0) throw new Error(`work release ${action} requires --release <name|version|id>.`);
      const { provider: issueProvider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
      if (!issueProvider.getRelease) throw new Error(`Provider '${issueProvider.source}' does not support release-pipeline links.`);
      const item = await issueProvider.get(id);
      const requested: WorkRelease[] = [];
      for (const releaseRef of releaseRefs) requested.push(await issueProvider.getRelease(releaseRef));
      const current = item.releases?.map((entry) => entry.id) ?? [];
      const selected = new Set(requested.map((release) => release.id));
      const linked = requested.some((release) => current.includes(release.id));
      const releases = action === 'link'
        ? [...new Set([...current, ...selected])]
        : current.filter((entry) => !selected.has(entry));
      const changed = releases.length !== current.length || releases.some((entry, index) => entry !== current[index]);
      const apply = flags.apply === true;
      if (apply && changed) await issueProvider.update(id, { releases });
      const names = requested.map((release) => `${release.pipeline.name}/${release.name}`).join(', ');
      return output(
        { dry_run: !apply, work_item: item.id, release_ids: [...selected], release: requested[0]?.id, changed, action, was_linked: linked, next_release_ids: releases },
        `${apply ? (action === 'link' ? 'Linked' : 'Unlinked') : `Would ${action}`} ${item.id} ${action === 'link' ? 'to' : 'from'} ${names}${changed ? '' : ' (no change)'}${apply ? '' : ' (dry run; pass --apply to write)'}`,
      );
    }

    if (action === 'create') {
      if (source !== 'local' || !provider.createRelease) {
        throw new Error('work release create is currently supported by the local provider only; use the source tracker for remote release administration.');
      }
      const input = {
        name: typeof flags.name === 'string' ? flags.name : (ref ?? ''),
        pipeline: typeof flags['release-pipeline'] === 'string' ? flags['release-pipeline'] : '',
        version: typeof flags['release-version'] === 'string' ? flags['release-version'] : undefined,
        targetDate: typeof flags['target-date'] === 'string' ? flags['target-date'] : undefined,
      };
      if (!input.name.trim() || !input.pipeline.trim()) throw new Error('work release create requires --name <name> and --release-pipeline <name>.');
      if (flags.apply !== true) return output({ dry_run: true, provider: source, input }, `Would create ${input.pipeline}/${input.name} (dry run; pass --apply to write)`);
      const release = await provider.createRelease(input);
      return output({ dry_run: false, release }, `Created ${release.id}: ${release.pipeline.name}/${release.name} [${release.stage.name}]`);
    }

    if (action === 'start' || action === 'complete' || action === 'cancel') {
      requireLocal(provider, 'release lifecycle emulation');
      if (!provider.transitionRelease) throw new Error(`Provider '${source}' does not implement release lifecycle transitions.`);
      const release = await requiredRelease(ref);
      const stage = action === 'start' ? 'started' : action === 'complete' ? 'completed' : 'canceled';
      const nextReleaseName = typeof flags['next-release'] === 'string' ? flags['next-release'] : undefined;
      if (nextReleaseName !== undefined && action !== 'complete') throw new Error('--next-release is valid only with release complete.');
      const rollover = flags['no-rollover'] !== true;
      if (flags.apply !== true) {
        return output(
          { dry_run: true, release, next_stage: stage, rollover: action === 'complete' ? rollover : false, next_release_name: nextReleaseName },
          `Would ${action} ${release.id} (${release.stage.type} -> ${stage}) (dry run; pass --apply to write)`,
        );
      }
      const result = await provider.transitionRelease(release.id, stage, {
        rollover: action === 'complete' ? rollover : false,
        nextReleaseName,
      });
      const detail = result.rollover
        ? `; moved ${result.movedIssues.length} open issue(s) to ${result.rollover.id}`
        : '';
      return output({ dry_run: false, ...result }, `${action === 'start' ? 'Started' : action === 'complete' ? 'Completed' : 'Canceled'} ${result.release.id}${detail}`);
    }

    throw new Error(`Unknown work release command '${action}'. Use list, show, create, link, unlink, start, complete or cancel.`);
  }

  async function runSubmit(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work submit requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const item = await provider.get(id);
    let headSha = typeof flags['head-sha'] === 'string' ? flags['head-sha'] : '';
    if (!headSha) {
      const head = await runner('git', ['rev-parse', 'HEAD'], { cwd });
      if (head.exitCode === 0) headSha = head.stdout.trim();
    }
    if (!headSha) throw new Error('work submit requires --head-sha <sha> (or a git HEAD).');
    const repoRef = item.repo ?? (typeof flags.repo === 'string' ? flags.repo : '');
    const [owner = '', name = ''] = repoRef.split('/');
    const existingPr =
      typeof flags.pr === 'string' && /^\d+$/.test(flags.pr)
        ? {
            number: Number.parseInt(flags.pr, 10),
            url:
              typeof flags['pr-url'] === 'string'
                ? flags['pr-url']
                : `https://github.com/${repoRef}/pull/${flags.pr}`,
          }
        : undefined;
    const plan = buildSubmitPlan({
      item,
      repo: { owner, name },
      ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
      ...(typeof flags.base === 'string' ? { baseBranch: flags.base } : {}),
      headSha,
      ...(existingPr ? { existingPr } : {}),
      ...(typeof flags.session === 'string' ? { sessionId: flags.session } : {}),
      provider: provider.source,
      hasToken: provider.source === 'linear' ? Boolean(process.env.LINEAR_API_KEY) : true,
    });
    const apply = flags.apply === true;
    if (!apply) {
      if (flags.json) stdout.write(`${JSON.stringify({ dry_run: true, plan }, null, 2)}\n`);
      else {
        stdout.write(`Submit plan for ${item.id} (${plan.branch} @ ${plan.headSha.slice(0, 12)})\n`);
        for (const op of plan.operations) stdout.write(`  - ${op.kind}: ${op.description}\n`);
        if (plan.preconditions.length > 0) stdout.write(`  preconditions: ${plan.preconditions.join('; ')}\n`);
        stdout.write('Dry run; pass --apply to sync status and link on the provider.\n');
      }
      return 0;
    }
    if (plan.preconditions.length > 0) {
      throw new Error(`work submit preconditions failed: ${plan.preconditions.join('; ')}`);
    }
    if (plan.statusSync.apply && plan.statusSync.next) {
      await provider.update(id, { status: plan.statusSync.next });
    }
    const url = plan.externalUrls[0]?.url;
    await provider.comment(
      id,
      `${plan.responseActivity.body}\n\n${plan.responseActivity.digest}${url ? `\n${url}` : ''}`,
    );
    const result = {
      dry_run: false,
      work_item: item.id,
      branch: plan.branch,
      head_sha: plan.headSha,
      status_sync: plan.statusSync,
      response_activity: plan.responseActivity,
      external_urls: plan.externalUrls,
    };
    if (flags.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else stdout.write(`Submitted ${item.id}: ${plan.statusSync.apply ? `status -> ${plan.statusSync.next}` : plan.statusSync.reason}\n`);
    return 0;
  }

  const PR_VIEW_FIELDS =
    'number,url,state,isDraft,reviewDecision,baseRefName,headSha,mergedAt,headRefName,title,body,comments,statusCheckRollup';
  const PR_LIST_FIELDS = 'number,title,body,headRefName,state,url';

  function parseGhJson<T>(stdout: string, what: string): T {
    try {
      return JSON.parse(stdout) as T;
    } catch {
      throw new Error(`${what} returned non-JSON: ${stdout.slice(0, 200)}`);
    }
  }

  async function ghCall(args: string[], cwd: string): Promise<string> {
    const result = await runner('gh', args, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(`gh ${args.slice(0, 2).join(' ')} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }

  async function runSyncIssues(
    flags: Record<string, string | boolean>,
    cwd: string,
    apply: boolean,
    now: string,
  ): Promise<number> {
    const directionRaw = typeof flags.direction === 'string' ? flags.direction : 'one-way';
    if (directionRaw !== 'one-way' && directionRaw !== 'two-way') {
      throw new Error(`Unknown sync direction '${directionRaw}'. Use one-way or two-way.`);
    }
    const repo =
      typeof flags.repo === 'string'
        ? flags.repo.trim()
        : (process.env.DIRGHA_WORK_REPO ?? process.env.GITHUB_REPO ?? '').trim();
    if (!repo) throw new Error('work sync --issues requires --repo owner/name (or DIRGHA_WORK_REPO).');
    const limit = parseIntegerFlag('limit', flags.limit);
    if (limit !== undefined && limit < 1) throw new Error('--limit must be a positive integer.');
    const result = await syncGithubIssues({
      cwd,
      repo,
      direction: directionRaw,
      apply,
      runner,
      now,
      ...(limit !== undefined ? { limit } : {}),
    });
    if (flags.json) {
      stdout.write(
        `${JSON.stringify(
          {
            schema: result.schema,
            dry_run: result.dryRun,
            repo: result.repo,
            direction: result.direction,
            plan: result.plan,
            applied: result.applied,
            commands: result.commands,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      const { plan } = result;
      stdout.write(
        `${apply ? 'Synced' : 'Would sync'} GitHub issues for ${result.repo} (${result.direction}): ${plan.create.length} create, ${plan.update.length} update, ${plan.push.length} push, ${plan.skipped.length} skipped\n`,
      );
      for (const entry of plan.create) stdout.write(`  + ${entry.item.id} [${entry.item.status}] ${entry.item.title}\n`);
      for (const entry of plan.update) stdout.write(`  ~ ${entry.itemId}: ${entry.changes.join(', ')}\n`);
      for (const entry of plan.push) {
        stdout.write(`  ^ ${entry.itemId}: ${entry.changes.join('; ')}\n`);
        for (const args of entry.commands) stdout.write(`      gh ${args.join(' ')}\n`);
      }
      for (const entry of plan.skipped) {
        stdout.write(`  = ${entry.itemId ?? `#${entry.issueNumber ?? '?'}`}: ${entry.reason}\n`);
      }
      if (!apply) stdout.write('Dry run; pass --apply to update local items and run gh write commands.\n');
    }
    return 0;
  }

  async function resolveSyncPrItem(
    ref: string | undefined,
    prNumber: number,
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<{ provider: WorkItemProvider; id: string }> {
    if (ref) return providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const provider = makeProvider({ source: 'local', ...providerOptions(flags, cwd) });
    const items = await provider.list();
    const matches = items.filter(
      (item) => (item.linkedPrs ?? []).includes(prNumber) || (item.url ?? '').includes(`/pull/${prNumber}`),
    );
    if (matches.length === 1) return { provider, id: matches[0]!.id };
    if (matches.length === 0) {
      throw new Error(
        `work sync --pr ${prNumber} requires a work item id (or link it with work link <id> --pr ${prNumber}).`,
      );
    }
    throw new Error(
      `work sync --pr ${prNumber} matches multiple work items (${matches.map((item) => item.id).join(', ')}); pass the item id.`,
    );
  }

  async function runSyncPr(
    ref: string | undefined,
    prNumber: number,
    flags: Record<string, string | boolean>,
    cwd: string,
    apply: boolean,
    now: string,
  ): Promise<number> {
    const { provider, id } = await resolveSyncPrItem(ref, prNumber, flags, cwd);
    const item = await provider.get(id);
    const repo = typeof flags.repo === 'string' ? flags.repo.trim() : item.repo ?? '';
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Error('work sync --pr requires --repo owner/name (or an item with repo).');
    }
    const rawPr = parseGhJson<Record<string, unknown>>(
      await ghCall(['pr', 'view', String(prNumber), '--repo', repo, '--json', PR_VIEW_FIELDS], cwd),
      'gh pr view',
    );
    const pr = normalizeGitHubPr(rawPr);
    const rules = await loadSyncRules({ cwd, rules: typeof flags.rule === 'string' ? [flags.rule] : [] });
    const statusPlan = planPrStatusSync({ item, pr, rules, now });
    const reviewPlan = planPrReviewState({ item, pr, now });
    let cancelPlan: ReturnType<typeof planCancelLinkedPrs> | undefined;
    if (item.status === 'canceled' || statusPlan.nextStatus === 'canceled') {
      const rawOpen = parseGhJson<Array<Record<string, unknown>>>(
        await ghCall(
          ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', PR_LIST_FIELDS],
          cwd,
        ),
        'gh pr list',
      );
      cancelPlan = planCancelLinkedPrs({
        item: { ...item, status: 'canceled' },
        prs: rawOpen.map((entry) => normalizeGitHubPr(entry)),
        repo,
        now,
      });
    }
    const linkedPrs = [...new Set([...(item.linkedPrs ?? []), pr.number])].sort((a, b) => a - b);
    const linkedPrsChanged = JSON.stringify(linkedPrs) !== JSON.stringify(item.linkedPrs ?? []);
    const previewChanged = Boolean(reviewPlan.previewUrl && reviewPlan.previewUrl !== item.previewUrl);
    const commands: string[][] = [];
    if (apply) {
      const update: WorkItemUpdateInput = {};
      if (statusPlan.changed) {
        update.status = statusPlan.nextStatus;
        if (statusPlan.nextStatus === 'done' && statusPlan.completedAt) {
          update.completedAt = statusPlan.completedAt;
        }
      }
      if (linkedPrsChanged) update.linkedPrs = linkedPrs;
      if (previewChanged && reviewPlan.previewUrl) update.previewUrl = reviewPlan.previewUrl;
      if (Object.keys(update).length > 0) await provider.update(id, update);
      if (statusPlan.comment) await provider.comment(id, statusPlan.activity.body);
      if (reviewPlan.changed) await provider.comment(id, reviewPlan.comment);
      for (const args of cancelPlan?.commands ?? []) {
        await ghCall(args, cwd);
        commands.push(args);
      }
    } else if (cancelPlan) {
      commands.push(...cancelPlan.commands);
    }
    const result = {
      dry_run: !apply,
      mode: 'pr',
      repo,
      work_item: item.id,
      pr: {
        number: pr.number,
        url: pr.url,
        state: pr.state,
        is_draft: pr.isDraft,
        review_decision: pr.reviewDecision ?? null,
        base_ref: pr.baseRefName,
        head_sha: pr.headSha,
      },
      status: statusPlan,
      review: reviewPlan,
      cancel_linked_prs: cancelPlan ?? null,
      linked_prs: linkedPrs,
      commands,
      ...(apply
        ? {
            applied: {
              status_changed: statusPlan.changed,
              commented: statusPlan.comment || reviewPlan.changed,
              preview_url: previewChanged ? reviewPlan.previewUrl ?? null : null,
              closed_prs: cancelPlan?.prs.length ?? 0,
            },
          }
        : {}),
    };
    if (flags.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const transition = statusPlan.changed ? ` (${item.status} -> ${statusPlan.nextStatus})` : '';
      stdout.write(
        `${apply ? 'Synced' : 'Would sync'} PR #${pr.number} on ${item.id}: ${statusPlan.reason}${transition}\n`,
      );
      stdout.write(
        `Review: ${reviewPlan.reviewDecision}; checks: ${reviewPlan.checks.summary}${reviewPlan.previewUrl ? `; preview: ${reviewPlan.previewUrl}` : ''}\n`,
      );
      if (cancelPlan && cancelPlan.prs.length > 0) {
        stdout.write(
          `${apply ? 'Closed' : 'Would close'} linked PRs: ${cancelPlan.prs.map((entry) => `#${entry.number}`).join(', ')}\n`,
        );
      }
      if (!apply) stdout.write('Dry run; pass --apply to update the work item and run gh commands.\n');
    }
    return 0;
  }

  async function runSync(
    positionals: string[],
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<number> {
    const prFlag = typeof flags.pr === 'string' ? flags.pr : undefined;
    if (prFlag !== undefined && !/^\d+$/.test(prFlag)) throw new Error('work sync --pr must be a PR number.');
    if (typeof flags.rule === 'string') parseRuleFlag(flags.rule);
    const prNumber = prFlag !== undefined ? Number.parseInt(prFlag, 10) : undefined;
    const issues = flags.issues === true;
    if (prNumber === undefined && !issues) throw new Error('work sync requires --pr <number> or --issues.');
    if (prNumber !== undefined && issues) {
      throw new Error('work sync accepts either --pr <number> or --issues, not both.');
    }
    if (issues && typeof flags.rule === 'string') {
      throw new Error('work sync --rule is only supported with --pr <number>.');
    }
    const apply = flags.apply === true;
    const now = new Date().toISOString();
    if (issues) return runSyncIssues(flags, cwd, apply, now);
    return runSyncPr(positionals[0], prNumber!, flags, cwd, apply, now);
  }

  async function runComment(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work comment requires a work item id.');
    const message = typeof flags.message === 'string' ? flags.message : '';
    if (!message.trim()) throw new Error('work comment requires --message <text>.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    await provider.comment(id, message);
    if (flags.json) stdout.write(`${JSON.stringify({ work_item: id, commented: true }, null, 2)}\n`);
    else stdout.write(`Commented on ${id}.\n`);
    return 0;
  }

  async function runClose(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work close requires a work item id.');
    const message = typeof flags.message === 'string' ? flags.message : undefined;
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const updated = provider.close
      ? await provider.close(id, { comment: message })
      : await provider.update(id, { status: 'done', comment: message });
    if (flags.json) stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    else stdout.write(`Closed ${updated.id} [${updated.status}].\n`);
    return 0;
  }

  async function runRelate(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work relate requires a work item id.');
    const typeRaw = positionals[1] ?? (typeof flags.type === 'string' ? flags.type : '');
    const otherRaw = positionals[2] ?? (typeof flags.to === 'string' ? flags.to : '');
    if (!typeRaw) throw new Error('work relate requires a relation type (blocks, blocked_by, related, duplicate).');
    if (!otherRaw) throw new Error('work relate requires another work item id.');
    const type = asRelationType(typeRaw);
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const remove = flags.remove === true;
    let updated: WorkItem;
    if (remove) {
      if (!provider.unrelate) throw new Error(`Provider '${provider.source}' does not support relations.`);
      updated = await provider.unrelate(id, type, otherRaw);
    } else {
      if (!provider.relate) throw new Error(`Provider '${provider.source}' does not support relations.`);
      updated = await provider.relate(id, type, otherRaw);
    }
    if (flags.json) stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    else stdout.write(`${remove ? 'Removed' : 'Added'} relation ${type} ${otherRaw} on ${updated.id}.\n`);
    return 0;
  }

  async function runCycle(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const sub = positionals[0];
    const rest = positionals.slice(1);
    const provider = makeProvider({ source: 'local', ...providerOptions(flags, cwd) });
    requireLocal(provider, 'cycle');
    if (!provider.listCycles || !provider.getCycle || !provider.createCycle || !provider.closeCycle) {
      throw new Error('Local provider does not expose cycles.');
    }
    const cycleRef = sub === 'add' ? (typeof flags.cycle === 'string' ? flags.cycle : rest[1]) : rest[0];
    if (cycleRef !== undefined && /^\d+$/.test(cycleRef)) {
      try {
        await provider.getCycle(cycleRef);
      } catch (error) {
        if (!String(error).includes('not found')) throw error;
        if (sub === 'add') return runRelease(['link', ...(rest[0] ? [rest[0]] : []), cycleRef], { ...flags, release: cycleRef, apply: true }, cwd);
        if (sub === 'close') return runRelease(['complete', cycleRef], { ...flags, apply: true }, cwd);
      }
    }
    switch (sub) {
      case 'create': {
        const name = typeof flags.name === 'string' ? flags.name : rest[0];
        const cycle = await provider.createCycle({
          name,
          startDate: typeof flags.start === 'string' ? flags.start : undefined,
          endDate: typeof flags.end === 'string' ? flags.end : undefined,
        });
        if (flags.json) stdout.write(`${JSON.stringify(cycle, null, 2)}\n`);
        else stdout.write(`Created ${cycle.id}: ${cycle.name} [${cycle.status}]\n`);
        return 0;
      }
      case 'list': {
        const cycles = await provider.listCycles();
        if (flags.json) stdout.write(`${JSON.stringify({ cycles }, null, 2)}\n`);
        else if (cycles.length === 0) stdout.write('No cycles.\n');
        else for (const cycle of cycles) printCycle(cycle);
        return 0;
      }
      case 'current': {
        const cycle = await provider.getCycle('current');
        if (flags.json) stdout.write(`${JSON.stringify(cycle, null, 2)}\n`);
        else printCycle(cycle);
        return 0;
      }
      case 'show': {
        const ref = rest[0];
        if (!ref) throw new Error('work cycle show requires a cycle id or name.');
        const cycle = await provider.getCycle(ref);
        if (flags.json) stdout.write(`${JSON.stringify(cycle, null, 2)}\n`);
        else printCycle(cycle);
        return 0;
      }
      case 'close': {
        const ref = rest[0];
        if (!ref) throw new Error('work cycle close requires a cycle id or name.');
        const cycle = await provider.closeCycle(ref);
        if (flags.json) stdout.write(`${JSON.stringify(cycle, null, 2)}\n`);
        else stdout.write(`Closed ${cycle.id}: ${cycle.name}\n`);
        return 0;
      }
      case 'add': {
        const itemRef = rest[0];
        const cycleRef = typeof flags.cycle === 'string' ? flags.cycle : rest[1];
        if (!itemRef) throw new Error('work cycle add requires a work item id.');
        if (!cycleRef) throw new Error('work cycle add requires --cycle <id|name>.');
        const { provider: itemProvider, id } = providerForRef(itemRef, asSource(flags.provider), providerOptions(flags, cwd));
        const updated = await itemProvider.update(id, { cycle: cycleRef });
        if (flags.json) stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
        else stdout.write(`Added ${updated.id} to ${updated.cycle}.\n`);
        return 0;
      }
      default:
        throw new Error(`Unknown work cycle command '${sub ?? ''}'. Use create, list, current, show, close or add.`);
    }
  }

  async function runProject(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const sub = positionals[0];
    const rest = positionals.slice(1);
    const provider = makeProvider({ source: 'local', ...providerOptions(flags, cwd) });
    requireLocal(provider, 'project');
    if (!provider.listProjects || !provider.getProject || !provider.createProject || !provider.updateProject) {
      throw new Error('Local provider does not expose projects.');
    }
    const targetDate =
      typeof flags['target-date'] === 'string'
        ? flags['target-date']
        : typeof flags.target === 'string'
          ? flags.target
          : undefined;
    switch (sub) {
      case 'create': {
        const name = typeof flags.name === 'string' ? flags.name : rest[0];
        if (!name) throw new Error('work project create requires --name <name>.');
        const project = await provider.createProject({
          name,
          description: typeof flags.description === 'string' ? flags.description : undefined,
          lead: typeof flags.lead === 'string' ? flags.lead : undefined,
          status: asProjectStatus(flags.status),
          targetDate,
        });
        if (flags.json) stdout.write(`${JSON.stringify(project, null, 2)}\n`);
        else stdout.write(`Created ${project.id}: ${project.name} [${project.status}]\n`);
        return 0;
      }
      case 'list': {
        const projects = await provider.listProjects();
        const items = await provider.list();
        const enriched = projects.map((project) => ({ ...project, progress: projectProgress(items, project.name) }));
        if (flags.json) stdout.write(`${JSON.stringify({ projects: enriched }, null, 2)}\n`);
        else if (enriched.length === 0) stdout.write('No projects.\n');
        else for (const project of enriched) printProject(project, project.progress);
        return 0;
      }
      case 'show': {
        const ref = rest[0];
        if (!ref) throw new Error('work project show requires a project id or name.');
        const project = await provider.getProject(ref);
        const items = await provider.list({ project: project.name });
        const progress = projectProgress(items, project.name);
        if (flags.json) stdout.write(`${JSON.stringify({ project, progress, items }, null, 2)}\n`);
        else {
          printProject(project, progress);
          for (const item of items) printItem(item);
        }
        return 0;
      }
      case 'update': {
        const ref = rest[0];
        if (!ref) throw new Error('work project update requires a project id or name.');
        const project = await provider.updateProject(ref, {
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
          ...(typeof flags.lead === 'string' ? { lead: flags.lead } : {}),
          ...(flags.status !== undefined ? { status: asProjectStatus(flags.status) } : {}),
          ...(targetDate !== undefined ? { targetDate } : {}),
        });
        if (flags.json) stdout.write(`${JSON.stringify(project, null, 2)}\n`);
        else stdout.write(`Updated ${project.id}: ${project.name} [${project.status}]\n`);
        return 0;
      }
      default:
        throw new Error(`Unknown work project command '${sub ?? ''}'. Use create, list, show or update.`);
    }
  }

  async function runView(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const sub = positionals[0];
    const rest = positionals.slice(1);
    const provider = makeProvider({ source: 'local', ...providerOptions(flags, cwd) });
    requireLocal(provider, 'view');
    if (!provider.listViews || !provider.getView || !provider.saveView || !provider.deleteView || !provider.runView) {
      throw new Error('Local provider does not expose saved views.');
    }
    switch (sub) {
      case 'save': {
        const name = rest[0] ?? (typeof flags.name === 'string' ? flags.name : '');
        if (!name) throw new Error('work view save requires a view name.');
        const view = await provider.saveView({ name, filter: buildFilter(flags), sort: buildSort(flags) });
        if (flags.json) stdout.write(`${JSON.stringify(view, null, 2)}\n`);
        else stdout.write(`Saved view '${view.name}'.\n`);
        return 0;
      }
      case 'list': {
        const views = await provider.listViews();
        if (flags.json) stdout.write(`${JSON.stringify({ views }, null, 2)}\n`);
        else if (views.length === 0) stdout.write('No saved views.\n');
        else for (const view of views) stdout.write(`${view.name}  ${JSON.stringify(view.filter)}${view.sort ? `  sort=${view.sort.field}:${view.sort.order}` : ''}\n`);
        return 0;
      }
      case 'show': {
        const name = rest[0];
        if (!name) throw new Error('work view show requires a view name.');
        const view = await provider.getView(name);
        if (flags.json) stdout.write(`${JSON.stringify(view, null, 2)}\n`);
        else stdout.write(`${view.name}\n  filter: ${JSON.stringify(view.filter)}\n  sort: ${view.sort ? `${view.sort.field} ${view.sort.order}` : '(default)'}\n`);
        return 0;
      }
      case 'run': {
        const name = rest[0];
        if (!name) throw new Error('work view run requires a view name.');
        const limit = parseIntegerFlag('limit', flags.limit);
        const items = await provider.runView(name, { limit });
        if (flags.json) stdout.write(`${JSON.stringify({ view: name, items }, null, 2)}\n`);
        else if (items.length === 0) stdout.write(`No work items in view '${name}'.\n`);
        else for (const item of items) printItem(item);
        return 0;
      }
      case 'delete': {
        const name = rest[0];
        if (!name) throw new Error('work view delete requires a view name.');
        await provider.deleteView(name);
        if (flags.json) stdout.write(`${JSON.stringify({ deleted: name }, null, 2)}\n`);
        else stdout.write(`Deleted view '${name}'.\n`);
        return 0;
      }
      default:
        throw new Error(`Unknown work view command '${sub ?? ''}'. Use save, list, show, run or delete.`);
    }
  }

  async function runBoard(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const filter = buildFilter(flags);
    const sort = buildSort(flags) ?? { field: 'priority' as const, order: 'asc' as const };
    if (flags.tui === true) {
      return runWorkTui({
        provider,
        filter,
        sort,
        ...(flags['no-color'] === true ? { color: false } : {}),
      });
    }
    const items = await listProviderItems(provider, source, filter, sort, undefined);
    const columns = buildBoard(items, { sort });
    if (flags.json) {
      stdout.write(`${JSON.stringify(boardToJson(columns), null, 2)}\n`);
    } else {
      const color = Boolean(stdout.isTTY && !process.env.NO_COLOR && flags['no-color'] !== true);
      stdout.write(renderBoard(columns, { color }));
    }
    return 0;
  }

  async function runTui(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const filter = buildFilter(flags);
    const sort = buildSort(flags) ?? { field: 'priority' as const, order: 'asc' as const };
    const tuiProvider: WorkItemProvider =
      source === 'local'
        ? provider
        : {
            source: provider.source,
            list: async (options = {}) =>
              listProviderItems(provider, source, { ...filter, ...options }, sort, options.limit),
            get: (id) => provider.get(id),
            create: (input) => provider.create(input),
            update: (id, input) => provider.update(id, input),
            comment: (id, body) => provider.comment(id, body),
          };
    return runWorkTui({
      provider: tuiProvider,
      filter,
      sort,
      ...(flags['no-color'] === true ? { color: false } : {}),
    });
  }

  async function runSearch(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const query = positionals.join(' ').trim() || (typeof flags.query === 'string' ? flags.query : '');
    if (!query) throw new Error('work search requires a query.');
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const items = await listProviderItems(provider, source, { ...buildFilter(flags), query }, undefined, undefined);
    if (flags.json) stdout.write(`${JSON.stringify({ query, items }, null, 2)}\n`);
    else if (items.length === 0) stdout.write(`No work items match '${query}'.\n`);
    else for (const item of items) printItem(item);
    return 0;
  }

  async function runActivity(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const provider = makeProvider({ source: 'local', ...providerOptions(flags, cwd) });
    requireLocal(provider, 'activity');
    if (!provider.listActivity) throw new Error('Local provider does not expose activity.');
    const item = positionals[0];
    const limit = parseIntegerFlag('limit', flags.limit);
    const activity = await provider.listActivity({ item, limit });
    if (flags.json) stdout.write(`${JSON.stringify({ activity }, null, 2)}\n`);
    else if (activity.length === 0) stdout.write('No activity.\n');
    else {
      for (const entry of activity) {
        stdout.write(`${entry.at}  ${entry.item}  ${entry.type}${entry.detail ? ` — ${entry.detail}` : ''}\n`);
      }
    }
    return 0;
  }

  async function runMetrics(
    flags: Record<string, string | boolean>,
    cwd: string,
    argv: readonly string[],
  ): Promise<number> {
    const sinceRaw = flags.since;
    if (sinceRaw === true) throw new Error('work metrics --since requires an ISO date.');
    if (sinceRaw !== undefined && typeof sinceRaw !== 'string') {
      throw new Error('work metrics --since requires an ISO date.');
    }
    if (sinceRaw !== undefined && sinceRaw.trim() !== '' && Number.isNaN(Date.parse(sinceRaw))) {
      throw new Error(`--since must be an ISO date (got '${sinceRaw}').`);
    }
    const receiptPaths = repeatedFlagValues(argv, 'receipts');
    if (flags.receipts === true && receiptPaths.length === 0) {
      throw new Error('work metrics --receipts requires a file or directory path.');
    }
    const report = await collectWorkMetrics({
      cwd,
      ...(sinceRaw && sinceRaw.trim() !== '' ? { since: sinceRaw } : {}),
      ...(receiptPaths.length > 0 ? { receiptPaths } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    if (flags.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(renderWorkMetrics(report));
    return 0;
  }

  async function runNext(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    const item = await pickNextWorkItem(provider, buildFilter(flags));
    if (flags.json) stdout.write(`${JSON.stringify({ item: item ?? null }, null, 2)}\n`);
    else if (!item) stdout.write('No ready work items.\n');
    else {
      printItem(item);
      if (item.acceptance.length > 0) {
        stdout.write('Acceptance criteria:\n');
        for (const entry of item.acceptance) stdout.write(`  - ${entry}\n`);
      }
    }
    return 0;
  }

  async function runAgent(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const ref = positionals[0];
    const command = typeof flags.command === 'string' ? flags.command : '';
    if (!command.trim()) throw new Error('work agent requires --command <cmd>.');
    const source = asSource(flags.provider) ?? 'local';
    let provider: WorkItemProvider;
    let itemId: string | undefined;
    if (ref) {
      const resolved = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
      provider = resolved.provider;
      itemId = resolved.id;
    } else {
      provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    }
    const result = await runWorkItemAgentSession({
      provider,
      cwd,
      itemId,
      filter: buildFilter(flags),
      command,
      base: typeof flags.base === 'string' ? flags.base : 'main',
      pr: parseIntegerFlag('pr', flags.pr),
      apply: flags.apply === true,
      runner,
      ...(deps.runCommand ? { runCommand: deps.runCommand } : {}),
      closeOnSuccess: flags['keep-open'] !== true,
      branch: flags['no-branch'] !== true,
    });
    if (flags.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (!result.picked) stdout.write('No ready work items.\n');
    else {
      stdout.write(`${result.dry_run ? 'Would run' : 'Ran'} ${result.work_item?.id}: ${result.work_item?.title}\n`);
      for (const step of result.steps) {
        stdout.write(`  - ${step.step}: ${step.detail}${step.applied ? '' : ' (dry run)'}\n`);
      }
      if (result.pr !== undefined) stdout.write(`PR: #${result.pr}${result.pr_url ? ` (${result.pr_url})` : ''}\n`);
      if (result.error) stdout.write(`Error: ${result.error}\n`);
    }
    return result.error ? 1 : 0;
  }

  async function runDecide(
    positionals: string[],
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work decide requires a work item id.');
    const decisionRaw = typeof flags.decision === 'string' ? flags.decision.toUpperCase() : '';
    if (!WORK_DECISION_VALUES.includes(decisionRaw as Decision)) {
      throw new Error(`work decide requires --decision ${WORK_DECISION_VALUES.join('|').toLowerCase()}.`);
    }
    const reasonCode = typeof flags['reason-code'] === 'string' ? flags['reason-code'] : '';
    if (!reasonCode.trim()) throw new Error('work decide requires --reason-code <code>.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), {
      cwd,
      repo: typeof flags.repo === 'string' ? flags.repo : undefined,
      runner,
    });
    const item = await provider.get(id);
    const actionId =
      typeof flags['action-id'] === 'string' && flags['action-id'].trim()
        ? flags['action-id']
        : `work.decision:${item.id}:${decisionRaw}:${reasonCode}`;
    let key: WorkDecisionKey;
    let keySource: 'explicit' | 'workspace-audit';
    if (typeof flags.key === 'string' && typeof flags['key-id'] === 'string') {
      key = { privateKey: await readFile(flags.key, 'utf8'), keyId: flags['key-id'] };
      keySource = 'explicit';
    } else {
      const keyPair = getOrCreateAuditKeyPair(cwd);
      key = { privateKey: keyPair.privateKey, keyId: `dirgha-cli:${keyPair.pubKeyHex.slice(0, 16)}` };
      keySource = 'workspace-audit';
    }
    const ledger = new EvidenceLedger(evidenceLedgerPath(cwd));
    const receipt = await recordWorkDecision(
      ledger,
      {
        actionId,
        workItemId: item.id,
        workItemExternalId: item.externalId,
        decision: decisionRaw as Decision,
        reasonCode,
        rationale: typeof flags.rationale === 'string' ? flags.rationale : undefined,
        proposedAction: typeof flags['proposed-action'] === 'string' ? flags['proposed-action'] : item.title,
        actor: typeof flags.actor === 'string' ? flags.actor : 'dirgha',
      },
      key,
    );
    const summary = workDecisionSummary(receipt);
    if (flags.json) stdout.write(`${JSON.stringify({ receipt, summary, key_source: keySource }, null, 2)}\n`);
    else {
      const keyNote = keySource === 'explicit' ? 'explicit key' : 'workspace audit key, created on first use';
      stdout.write(
        `Recorded ${summary.decision} for ${summary.workItemId} (${summary.reasonCode}) — receipt ${summary.receiptId ?? 'unsigned'} signed by ${summary.keyId ?? 'unknown'} (${keyNote})\n`,
      );
    }
    return 0;
  }

  async function runDecisions(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const decisionFilter = typeof flags.decision === 'string' ? flags.decision.toUpperCase() : undefined;
    if (decisionFilter && !WORK_DECISION_VALUES.includes(decisionFilter as Decision)) {
      throw new Error(`--decision must be one of ${WORK_DECISION_VALUES.join(', ')}.`);
    }
    const ledger = new EvidenceLedger(evidenceLedgerPath(cwd));
    const receipts = await listWorkDecisions(ledger, {
      workItemId: typeof flags.item === 'string' ? flags.item : undefined,
      decision: decisionFilter as Decision | undefined,
    });
    const summaries = receipts.map(workDecisionSummary);
    let verification: WorkDecisionVerification | undefined;
    if (flags.verify === true) {
      const publicKey =
        typeof flags['public-key'] === 'string'
          ? await readFile(flags['public-key'], 'utf8')
          : getOrCreateAuditKeyPair(cwd).publicKey;
      verification = verifyWorkDecisions(receipts, publicKey);
    }
    if (flags.json) {
      stdout.write(`${JSON.stringify({ decisions: summaries, ...(verification ? { verification } : {}) }, null, 2)}\n`);
    } else {
      if (summaries.length === 0) stdout.write('No work decisions recorded.\n');
      for (const summary of summaries) {
        stdout.write(
          `${summary.issuedAt}  ${summary.decision.padEnd(13)} ${summary.workItemId ?? '?'}  ${summary.reasonCode}${summary.rationale ? ` — ${summary.rationale}` : ''}\n`,
        );
      }
      if (verification) {
        stdout.write(
          verification.ok
            ? `Verified ${verification.verified} decision receipt(s).\n`
            : `Verification failed: ${verification.failures.length} of ${summaries.length} receipt(s) invalid.\n`,
        );
      }
    }
    return verification && !verification.ok ? 1 : 0;
  }

  function runProviders(flags: Record<string, string | boolean>): number {
    const providers = [
      {
        source: 'local',
        configured: true,
        detail: '.dirgha/work/items.json',
        capabilities: [
          'items',
          'cycles',
          'projects',
          'relations',
          'sub-items',
          'comments',
          'activity',
          'views',
          'board',
          'tui',
          'agent',
          'metrics',
        ],
      },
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
    description: 'Native, local-first work items for the issue -> PR loop',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseWorkFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if (flags.help === true || flags.h === true || positionals.length === 0) {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 1 : 0;
      }
      const sub = positionals[0];
      try {
        if (flags.release !== undefined && repeatedFlagValues(argv, 'release').length === 0) {
          throw new Error('--release requires a release reference.');
        }
        for (const releaseRef of parsedReleaseValues(argv)) {
          if (!releaseRef) throw new Error('--release requires a non-empty release reference.');
        }
        for (const name of ['release', 'release-pipeline', 'release-stage', 'release-version', 'next-release']) {
          if (flags[name] === true) throw new Error(`--${name} requires a value.`);
          if (typeof flags[name] === 'string' && !(flags[name] as string).trim()) {
            throw new Error(`--${name} requires a non-empty value.`);
          }
        }
        const invalidReleaseRefs = repeatedFlagValues(argv, 'release').some((ref) => ref.split(',').some((part) => !part.trim()));
        if (invalidReleaseRefs) throw new Error('--release requires a non-empty release reference.');
        switch (sub) {
          case 'list':
            return await runList(flags, cwd);
          case 'show':
            return await runShow(positionals.slice(1), flags, cwd);
          case 'new':
            return await runNew(flags, cwd, parsedReleaseValues(argv));
          case 'update':
          case 'edit':
            return await runUpdate(positionals.slice(1), flags, cwd, parsedReleaseValues(argv));
          case 'start':
            return await runStart(positionals.slice(1), flags, cwd);
          case 'link':
            return await runLink(positionals.slice(1), flags, cwd);
          case 'submit':
            return await runSubmit(positionals.slice(1), flags, cwd);
          case 'sync':
            return await runSync(positionals.slice(1), flags, cwd);
          case 'comment':
            return await runComment(positionals.slice(1), flags, cwd);
          case 'decide':
            return await runDecide(positionals.slice(1), flags, cwd);
          case 'decisions':
            return await runDecisions(flags, cwd);
          case 'close':
            return await runClose(positionals.slice(1), flags, cwd);
          case 'relate':
            return await runRelate(positionals.slice(1), flags, cwd);
          case 'release':
            return await runRelease(positionals.slice(1), flags, cwd);
          case 'cycle':
            return await runCycle(positionals.slice(1), flags, cwd);
          case 'project':
            return await runProject(positionals.slice(1), flags, cwd);
          case 'view':
            return await runView(positionals.slice(1), flags, cwd);
          case 'board':
            return await runBoard(flags, cwd);
          case 'tui':
            return await runTui(flags, cwd);
          case 'search':
            return await runSearch(positionals.slice(1), flags, cwd);
          case 'activity':
            return await runActivity(positionals.slice(1), flags, cwd);
          case 'metrics':
            return await runMetrics(flags, cwd, argv);
          case 'next':
            return await runNext(flags, cwd);
          case 'agent':
            return await runAgent(positionals.slice(1), flags, cwd);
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
