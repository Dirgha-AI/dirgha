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

import type { KeyObject } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import { EvidenceLedger, evidenceLedgerPath } from '../../evidence/index.js';
import { getOrCreateAuditKeyPair } from '../../gateway/audit/audit-keypair.js';
import type { Decision } from '../../modules/decisions.js';
import { payloadSha256 } from '../../receipts/index.js';
import { verifyPrMergeDecision } from '../../pr/receipt.js';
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
  filterWorkItems,
  loadSyncRules,
  normalizeGitHubPr,
  sortWorkItems,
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
  recordWorkDecision,
  buildDecisionDocContainer,
  createLinearDocumentClient,
  syncDecisionDoc,
  type DecisionDocSyncResult,
  verifyWorkDecisions,
  workDecisionSummary,
  WORKFLOW_ACTOR_KINDS,
  WORKFLOW_EVENTS,
  applyWorkflowTransition,
  describeWorkflow,
  foldWorkflowJournal,
  normalizeWorkflowState,
  readWorkflowJournal,
  recordWorkflowReview,
  verifyWorkReviewReceipt,
  verifyWorkTransitionReceipt,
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
  type WorkflowActorKind,
  type WorkflowEvent,
  type WorkflowMergeDecisionRecord,
  type WorkflowPullRequestRef,
  type WorkflowReviewRecord,
  type WorkflowReviewVerdict,
  type WorkflowState,
} from '../../work/index.js';

const HELP = `Usage: dirgha work <command> [options]

Native, local-first work items for the issue -> PR loop. The local provider
stores everything under .dirgha/work/ (items, cycles, projects, views,
activity) with no external service. Optional providers: linear (GraphQL;
LINEAR_API_KEY), github (gh CLI; --repo owner/name), gitlab (REST API v4;
--repo group/project, GITLAB_TOKEN, GITLAB_URL).

Commands:
  list [filters] [--sort <field>] [--order asc|desc] [--limit N] [--view <name>]
       [--provider local|linear|github|gitlab] [--repo owner/name] [--json]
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
  decisions --sync-doc [--doc-title <title>] [--doc-id <id>]
            [--project <id> | --team <id> | --issue <id>] [--verify]
            [--apply] [--json]
      Publish the signed decision log as a Linear document. Dry-run by
      default: prints the planned action and never calls Linear; --apply
      creates the document (needs one container: --project, --team or
      --issue) or updates the existing document with the same title when its
      content differs. With --verify, an invalid receipt blocks the sync.
  close <id> [--message <text>] [--provider ...] [--json]
  relate <id> <blocks|blocked_by|related|duplicate> <other> [--remove] [--json]
  cycle create [--name <name>] [--start <iso>] [--end <iso>] [--json]
  cycle list|current|show <id|name>|close <id|name>|add <item> --cycle <id|name>
  project create --name <name> [--description <d>] [--lead <who>]
          [--status planned|started|paused|completed|canceled]
          [--target-date <iso>] [--json]
  project list|show <id|name>|update <id|name> ...
  view save <name> [filters] [--sort <field>] [--order asc|desc] [--json]
  view list|show <name>|run <name> [--limit N]|delete <name>
  views --provider linear [--json]
      Discover custom views accessible to the current Linear account. Use their
      id or slug with work list --view. Selection is evaluated by Linear;
      grouping, layout, sharing and edits remain in Linear. Local saved views
      use the singular work view command and are unchanged by this adapter.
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
  states [--json]
      Print the workflow state machine: states, transitions, allowed actor
      kinds and the receipt each transition emits.
  transition <id> --event <${WORKFLOW_EVENTS.join('|')}>
      --actor-kind <human|agent|dag|connector> --actor <name> [--to <state>]
      [--reason <text>] [--run-id <id>] [--branch <b>] [--dag-node <n>]
      [--dag-run <r>] [--pr <n> --repo <owner/name> --head-sha <sha>]
      [--reviewer <name> --verdict approve|reject|abstain]
      [--merge-decision <receipt.json> --public-key <public.pem>]
      [--provider ...] [--key <private.pem> --key-id <id>] [--apply] [--json]
      Evaluate one work-item workflow transition. Dry-run by default; --apply
      signs a dirgha.receipt/v1 (work.transition) receipt, appends the
      workflow journal and mirrors the new state into the tracker.
  review <id> --verdict approve|reject|abstain --reviewer <name>
      [--reviewer-kind human|agent|dag] [--head-sha <sha>]
      [--artifact-sha256 <hex>] [--apply] [--json]
      Record a signed work.review receipt on an item in review.
  history <id> [--verify] [--json]
      Fold the workflow journal for an item: current state, run, PR, reviews
      and merge decision, with optional offline receipt verification.

Options:
  --provider <source>   local | linear | github | gitlab (default: inferred
                        from the id prefix, else local)
  --repo <owner/name>   GitHub repository (github provider) or group/project
                        (gitlab provider)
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

const SOURCES: readonly WorkItemSource[] = ['local', 'linear', 'github', 'gitlab'];
const RELATION_TYPES: readonly WorkRelationType[] = ['blocks', 'blocked_by', 'related', 'duplicate'];

function asSource(value: string | boolean | undefined): WorkItemSource | undefined {
  if (typeof value !== 'string') return undefined;
  if (!SOURCES.includes(value as WorkItemSource)) {
    throw new Error(`Unknown provider '${value}'. Use local, linear, github or gitlab.`);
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
  stdout.write(`${item.id}  [${item.status}]  @${item.assignee?.trim() || 'unassigned'}  ${item.title}\n`);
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
    if (source === 'local') {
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
    const viewName = typeof flags.view === 'string' ? flags.view.trim() : undefined;
    if (viewName) {
      if (!provider.runView) throw new Error(`Provider '${source}' does not support saved views.`);
      if (source === 'local') {
        items = await provider.runView(viewName, { limit });
      } else {
        // Read the entire remote selection before applying additional filters and
        // limits, so narrowing a view cannot discard matching later pages.
        items = filterWorkItems(await provider.runView(viewName), filter);
        if (sort) items = sortWorkItems(items, sort);
        if (limit !== undefined) items = items.slice(0, limit);
      }
    } else {
      items = await listProviderItems(provider, source, filter, sort, limit);
    }
    if (flags.json) {
      const selection = viewName ? { view: viewName } : {};
      stdout.write(`${JSON.stringify({ provider: source, ...selection, items }, null, 2)}\n`);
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

  async function runNew(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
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
    });
    if (flags.json) stdout.write(`${JSON.stringify(item, null, 2)}\n`);
    else stdout.write(`Created ${item.id}: ${item.title}\n`);
    return 0;
  }

  async function runUpdate(positionals: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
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
      hasToken:
        provider.source === 'linear'
          ? Boolean(process.env.LINEAR_API_KEY)
          : provider.source === 'gitlab'
            ? Boolean(process.env.GITLAB_TOKEN || process.env.DIRGHA_GITLAB_TOKEN || process.env.GITLAB_PRIVATE_TOKEN)
            : true,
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

  async function runViewReferences(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const source = asSource(flags.provider) ?? 'local';
    const provider = makeProvider({ source, ...providerOptions(flags, cwd) });
    if (source !== 'linear' || !provider.listViewReferences) {
      throw new Error('work views discovers read-only Linear custom views; local saved views use work view.');
    }
    const views = await provider.listViewReferences();
    if (flags.json) stdout.write(`${JSON.stringify({ provider: source, system_of_record: 'linear', views }, null, 2)}\n`);
    else if (views.length === 0) stdout.write('No accessible Linear custom views.\n');
    else {
      for (const view of views) {
        const display = [view.preferences?.layout, view.preferences?.grouping].filter(Boolean).join('/');
        const scope = view.shared ? 'shared' : 'personal';
        stdout.write(`${view.slugId}  ${view.name}  [${view.modelName}; ${scope}]${display ? `  ${display}` : ''}\n`);
      }
    }
    return 0;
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
    let docSync: DecisionDocSyncResult | undefined;
    let docRefusal: string | undefined;
    if (flags['sync-doc'] === true) {
      if (verification && !verification.ok) {
        docRefusal = `refusing to sync an unverified decision log: ${verification.failures.length} of ${summaries.length} receipt(s) invalid`;
      } else {
        const apply = flags.apply === true;
        const container = buildDecisionDocContainer({
          ...(typeof flags.project === 'string' ? { projectId: flags.project } : {}),
          ...(typeof flags.team === 'string' ? { teamId: flags.team } : {}),
          ...(typeof flags.issue === 'string' ? { issueId: flags.issue } : {}),
        });
        const client = apply
          ? createLinearDocumentClient({
              apiKey: process.env.DIRGHA_LINEAR_API_KEY || process.env.LINEAR_API_KEY,
              accessToken: process.env.DIRGHA_LINEAR_ACCESS_TOKEN,
            })
          : undefined;
        docSync = await syncDecisionDoc({
          summaries,
          ...(client ? { client } : {}),
          ...(typeof flags['doc-title'] === 'string' ? { title: flags['doc-title'] } : {}),
          ...(typeof flags['doc-id'] === 'string' ? { documentId: flags['doc-id'] } : {}),
          ...(container ? { container } : {}),
          apply,
        });
      }
    }
    if (flags.json) {
      stdout.write(
        `${JSON.stringify(
          {
            decisions: summaries,
            ...(verification ? { verification } : {}),
            ...(docSync ? { docSync } : {}),
            ...(docRefusal ? { docSyncError: docRefusal } : {}),
          },
          null,
          2,
        )}\n`,
      );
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
      if (docRefusal) stderr.write(`${docRefusal}\n`);
      if (docSync) {
        const target = docSync.document_id ? ` (${docSync.document_id})` : '';
        stdout.write(`Decision document: ${docSync.action} '${docSync.title}'${target} — ${docSync.reason}\n`);
        if (docSync.dry_run) stdout.write('Dry run: nothing sent to Linear; pass --apply to sync.\n');
        else if (docSync.applied) stdout.write(`Synced Linear document '${docSync.title}' (${docSync.action}).\n`);
      }
    }
    return (verification && !verification.ok) || docRefusal ? 1 : 0;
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
      {
        source: 'gitlab',
        configured: Boolean(
          process.env.GITLAB_PROJECT &&
            (process.env.GITLAB_TOKEN || process.env.DIRGHA_GITLAB_TOKEN || process.env.GITLAB_PRIVATE_TOKEN),
        ),
        detail: '--repo group/project (or GITLAB_PROJECT) and GITLAB_TOKEN (or DIRGHA_GITLAB_TOKEN)',
      },
    ];
    if (flags.json) stdout.write(`${JSON.stringify({ providers }, null, 2)}\n`);
    else for (const provider of providers) stdout.write(`${provider.source}: ${provider.configured ? 'configured' : 'not configured'} (${provider.detail})\n`);
    return 0;
  }

  async function resolveWorkflowKey(
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<{ privateKey: string | KeyObject; keyId: string; keySource: 'explicit' | 'workspace-audit' }> {
    if (typeof flags.key === 'string' && typeof flags['key-id'] === 'string') {
      return { privateKey: await readFile(flags.key, 'utf8'), keyId: flags['key-id'], keySource: 'explicit' };
    }
    const keyPair = getOrCreateAuditKeyPair(cwd);
    return {
      privateKey: keyPair.privateKey,
      keyId: `dirgha-cli:${keyPair.pubKeyHex.slice(0, 16)}`,
      keySource: 'workspace-audit',
    };
  }

  function runStates(flags: Record<string, string | boolean>): number {
    const described = describeWorkflow();
    if (flags.json) {
      stdout.write(`${JSON.stringify(described, null, 2)}\n`);
      return 0;
    }
    stdout.write(`States: ${described.states.join(' → ')}\n\n`);
    for (const spec of described.transitions) {
      stdout.write(
        `${spec.event.padEnd(18)} ${spec.from.join('|')} → ${spec.to}  actors=${spec.actors.join(',')}  receipt=${spec.receipt}\n`,
      );
    }
    return 0;
  }

  /**
   * Load and verify a signed `pr.merge.decision` receipt so the `merge`
   * transition can satisfy its `merge_decision_allow` guard from the CLI.
   */
  async function loadMergeDecision(
    receiptPath: string,
    publicKey: string | KeyObject,
  ): Promise<WorkflowMergeDecisionRecord> {
    let receipt: unknown;
    try {
      receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    } catch (error) {
      throw new Error(
        `--merge-decision could not be read as JSON (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    const verification = verifyPrMergeDecision(receipt, { publicKey });
    if (!verification.ok) {
      throw new Error(
        `--merge-decision receipt failed verification (${verification.reason || 'invalid'}).`,
      );
    }
    const payload = (verification.payload ?? {}) as Record<string, unknown>;
    const verdict = payload.verdict;
    if (verdict !== 'allow' && verdict !== 'refuse') {
      throw new Error('--merge-decision receipt has no allow|refuse verdict.');
    }
    const headSha = typeof payload.head_sha === 'string' ? payload.head_sha.toLowerCase() : '';
    if (!/^[0-9a-f]{40}$/.test(headSha)) {
      throw new Error('--merge-decision receipt has no 40-hex head_sha.');
    }
    const repo = typeof payload.repo === 'string' && payload.repo ? payload.repo : undefined;
    const pr = typeof payload.pr === 'number' && Number.isInteger(payload.pr) ? payload.pr : undefined;
    return {
      verdict,
      head_sha: headSha,
      ...(repo ? { repo } : {}),
      ...(pr !== undefined ? { pr } : {}),
      receipt_sha256: payloadSha256(verification.payload),
    };
  }

  async function runTransition(
    positionals: string[],
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work transition requires a work item id.');
    const event = typeof flags.event === 'string' ? flags.event : '';
    if (!WORKFLOW_EVENTS.includes(event as WorkflowEvent)) {
      throw new Error(`work transition requires --event <${WORKFLOW_EVENTS.join('|')}>.`);
    }
    const actorKind = typeof flags['actor-kind'] === 'string' ? flags['actor-kind'] : 'human';
    if (!WORKFLOW_ACTOR_KINDS.includes(actorKind as WorkflowActorKind)) {
      throw new Error(`--actor-kind must be one of ${WORKFLOW_ACTOR_KINDS.join(', ')}.`);
    }
    const actorName = typeof flags.actor === 'string' && flags.actor.trim() ? flags.actor.trim() : 'cli';
    const run =
      typeof flags['run-id'] === 'string'
        ? {
            id: flags['run-id'],
            ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
            ...(typeof flags['dag-node'] === 'string' ? { dag_node: flags['dag-node'] } : {}),
            ...(typeof flags['dag-run'] === 'string' ? { dag_run: flags['dag-run'] } : {}),
          }
        : undefined;
    let pr: WorkflowPullRequestRef | undefined;
    if (flags.pr !== undefined) {
      const prText = typeof flags.pr === 'string' ? flags.pr : '';
      if (!/^\d+$/.test(prText)) throw new Error('--pr must be a pull request number.');
      const repoText = typeof flags.repo === 'string' ? flags.repo : '';
      const headSha = typeof flags['head-sha'] === 'string' ? flags['head-sha'] : '';
      pr = {
        repo: repoText,
        number: Number(prText),
        head_sha: headSha,
        ...(typeof flags['pr-url'] === 'string' ? { url: flags['pr-url'] } : {}),
        ...(typeof flags.base === 'string' ? { base: flags.base } : {}),
      };
    }
    let review: WorkflowReviewRecord | undefined;
    if (typeof flags.reviewer === 'string' && typeof flags.verdict === 'string') {
      if (!['approve', 'reject', 'abstain'].includes(flags.verdict)) {
        throw new Error('--verdict must be approve, reject or abstain.');
      }
      const reviewerKind = typeof flags['reviewer-kind'] === 'string' ? flags['reviewer-kind'] : 'agent';
      if (!WORKFLOW_ACTOR_KINDS.includes(reviewerKind as WorkflowActorKind)) {
        throw new Error(`--reviewer-kind must be one of ${WORKFLOW_ACTOR_KINDS.join(', ')}.`);
      }
      review = {
        reviewer: { kind: reviewerKind as WorkflowActorKind, name: flags.reviewer },
        verdict: flags.verdict as WorkflowReviewVerdict,
        ...(typeof flags['head-sha'] === 'string' ? { head_sha: flags['head-sha'] } : {}),
        ...(typeof flags['artifact-sha256'] === 'string' ? { artifact_sha256: flags['artifact-sha256'] } : {}),
      };
    }
    let mergeDecision: WorkflowMergeDecisionRecord | undefined;
    if (typeof flags['merge-decision'] === 'string') {
      const publicKey =
        typeof flags['public-key'] === 'string'
          ? await readFile(flags['public-key'], 'utf8')
          : getOrCreateAuditKeyPair(cwd).publicKey;
      mergeDecision = await loadMergeDecision(flags['merge-decision'], publicKey);
    }
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const key = await resolveWorkflowKey(flags, cwd);
    const result = await applyWorkflowTransition({
      provider,
      cwd,
      itemId: id,
      event: event as WorkflowEvent,
      actor: { kind: actorKind as WorkflowActorKind, name: actorName },
      ...(typeof flags.to === 'string' ? { to: flags.to as WorkflowState } : {}),
      ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
      ...(run ? { run } : {}),
      ...(pr ? { pr } : {}),
      ...(review ? { review } : {}),
      ...(mergeDecision ? { mergeDecision } : {}),
      key: { privateKey: key.privateKey, keyId: key.keyId },
      apply: flags.apply === true,
    });
    if (flags.json) stdout.write(`${JSON.stringify({ ...result, key_source: key.keySource }, null, 2)}\n`);
    else if (!result.evaluation.allowed) {
      stdout.write(`Refused (${result.evaluation.code ?? 'refused'}): ${result.evaluation.message ?? ''}\n`);
    } else {
      stdout.write(
        `${result.applied ? 'Applied' : 'Would apply'} ${result.evaluation.event}: ${result.evaluation.from} → ${result.evaluation.to} on ${result.work_item.id}\n`,
      );
      for (const guard of result.evaluation.guards) {
        stdout.write(`  - ${guard.id}: ${guard.passed ? 'pass' : 'FAIL'}${guard.detail ? ` (${guard.detail})` : ''}\n`);
      }
      if (result.receipt) stdout.write(`Receipt: ${result.receipt.payload_sha256} (${result.receipt_file})\n`);
      else stdout.write('Dry run; pass --apply to sign the receipt and update the item.\n');
    }
    return result.evaluation.allowed ? 0 : 1;
  }

  async function runReview(
    positionals: string[],
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work review requires a work item id.');
    const verdict = typeof flags.verdict === 'string' ? flags.verdict : '';
    if (!['approve', 'reject', 'abstain'].includes(verdict)) {
      throw new Error('work review requires --verdict approve|reject|abstain.');
    }
    const reviewerName = typeof flags.reviewer === 'string' ? flags.reviewer.trim() : '';
    if (!reviewerName) throw new Error('work review requires --reviewer <name>.');
    const reviewerKind = typeof flags['reviewer-kind'] === 'string' ? flags['reviewer-kind'] : 'agent';
    if (!WORKFLOW_ACTOR_KINDS.includes(reviewerKind as WorkflowActorKind)) {
      throw new Error(`--reviewer-kind must be one of ${WORKFLOW_ACTOR_KINDS.join(', ')}.`);
    }
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const key = await resolveWorkflowKey(flags, cwd);
    const result = await recordWorkflowReview({
      provider,
      cwd,
      itemId: id,
      reviewer: {
        kind: reviewerKind as WorkflowActorKind,
        name: reviewerName,
        ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
      },
      verdict: verdict as WorkflowReviewVerdict,
      ...(typeof flags['head-sha'] === 'string' ? { headSha: flags['head-sha'] } : {}),
      ...(typeof flags['artifact-sha256'] === 'string' ? { artifactSha256: flags['artifact-sha256'] } : {}),
      key: { privateKey: key.privateKey, keyId: key.keyId },
      apply: flags.apply === true,
    });
    if (flags.json) stdout.write(`${JSON.stringify({ ...result, key_source: key.keySource }, null, 2)}\n`);
    else if (!result.recorded) {
      stdout.write(
        `Would record review ${result.review.verdict} by ${result.review.reviewer.name} on ${result.work_item.id} (pass --apply to sign)\n`,
      );
    } else {
      stdout.write(
        `Recorded review ${result.review.verdict} by ${result.review.reviewer.name} on ${result.work_item.id} — receipt ${result.receipt?.payload_sha256 ?? 'unsigned'} (${result.receipt_file})\n`,
      );
    }
    return 0;
  }

  async function runHistory(
    positionals: string[],
    flags: Record<string, string | boolean>,
    cwd: string,
  ): Promise<number> {
    const ref = positionals[0];
    if (!ref) throw new Error('work history requires a work item id.');
    const { provider, id } = providerForRef(ref, asSource(flags.provider), providerOptions(flags, cwd));
    const item = await provider.get(id);
    const projection = foldWorkflowJournal(await readWorkflowJournal(cwd), item.id);
    const state = projection.state ?? normalizeWorkflowState(item.status);
    let verification:
      | { ok: boolean; verified: number; failures: Array<{ file: string; reason: string }> }
      | undefined;
    if (flags.verify === true) {
      const publicKey =
        typeof flags['public-key'] === 'string'
          ? await readFile(flags['public-key'], 'utf8')
          : getOrCreateAuditKeyPair(cwd).publicKey;
      const failures: Array<{ file: string; reason: string }> = [];
      let verified = 0;
      for (const entry of projection.entries) {
        const file = entry.receipt?.file;
        if (!file) continue;
        try {
          const receipt = JSON.parse(await readFile(file, 'utf8')) as unknown;
          const result =
            entry.receipt?.kind === 'work.review'
              ? verifyWorkReviewReceipt(receipt, { publicKey })
              : verifyWorkTransitionReceipt(receipt, { publicKey });
          if (result.ok) verified += 1;
          else failures.push({ file, reason: result.reason });
        } catch (error) {
          failures.push({ file, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      verification = { ok: failures.length === 0, verified, failures };
    }
    if (flags.json) {
      stdout.write(
        `${JSON.stringify(
          {
            work_item: item.id,
            state,
            tracker_status: item.status,
            journal: projection,
            ...(verification ? { verification } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stdout.write(
        `${item.id} [${state}${item.status !== state ? ` | tracker: ${item.status}` : ''}] ${item.title}\n`,
      );
      if (projection.entries.length === 0) stdout.write('No workflow transitions recorded.\n');
      for (const entry of projection.entries) {
        const receipt = entry.receipt ? ` receipt=${entry.receipt.payload_sha256.slice(0, 12)}` : '';
        stdout.write(
          `  ${entry.at}  ${entry.event.padEnd(18)} ${entry.from} → ${entry.to}  (${entry.actor.kind}:${entry.actor.name})${receipt}\n`,
        );
      }
      if (verification) {
        stdout.write(
          verification.ok
            ? `Verified ${verification.verified} receipt(s).\n`
            : `Verification failed: ${verification.failures.length} invalid receipt(s).\n`,
        );
      }
    }
    return verification && !verification.ok ? 1 : 0;
  }

  return {
    name: 'work',
    description: 'Native, local-first work items for the issue -> PR loop',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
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
          case 'update':
          case 'edit':
            return await runUpdate(positionals.slice(1), flags, cwd);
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
          case 'cycle':
            return await runCycle(positionals.slice(1), flags, cwd);
          case 'project':
            return await runProject(positionals.slice(1), flags, cwd);
          case 'view':
            return await runView(positionals.slice(1), flags, cwd);
          case 'views':
            return await runViewReferences(flags, cwd);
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
          case 'states':
            return runStates(flags);
          case 'transition':
            return await runTransition(positionals.slice(1), flags, cwd);
          case 'review':
            return await runReview(positionals.slice(1), flags, cwd);
          case 'history':
            return await runHistory(positionals.slice(1), flags, cwd);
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
