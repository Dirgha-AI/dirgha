/** Apache-2.0 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import { createWorkItemProvider, queryWorkItems } from '../../../work/index.js';
import type { WorkItem, WorkItemProvider } from '../../../work/index.js';

function item(id: string, title: string, revenue: number | null, customer: string): WorkItem {
  return {
    source: 'linear',
    id: `linear:${id}`,
    externalId: id,
    title,
    description: 'Work description',
    status: 'planned',
    priority: id === 'ENG-1' ? 1 : 4,
    labels: [],
    acceptance: [],
    customers: [{ id: `customer-${customer.toLowerCase()}`, name: customer, externalIds: [], domains: [], urls: [], ...(revenue === null ? {} : { revenue }) }],
    customerRevenue: revenue,
    customerRevenueKnown: revenue !== null,
    customerRequestCount: 1,
    customerImportantRequestCount: id === 'ENG-1' ? 1 : 0,
    customerRequests: [{
      id: `need-${id}`,
      priority: id === 'ENG-1' ? 1 : 0,
      body: 'Please implement the requested change.',
      customer: { id: `customer-${customer.toLowerCase()}`, name: customer, externalIds: [], domains: [], urls: [], ...(revenue === null ? {} : { revenue }) },
    }],
  };
}

let cwd = '';

async function jsonOutput(cmd: ReturnType<typeof createWorkSubcommand>, argv: string[]) {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    String(chunk);
    return true;
  });
  const errors = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    String(chunk);
    return true;
  });
  try {
    const code = await cmd.run(argv, { cwd });
    const stdout = output.mock.calls.map(([chunk]) => String(chunk)).join('');
    const stderr = errors.mock.calls.map(([chunk]) => String(chunk)).join('');
    let json: { items?: WorkItem[]; item?: WorkItem; work_item?: WorkItem } | undefined;
    try { json = JSON.parse(stdout) as { items?: WorkItem[]; item?: WorkItem; work_item?: WorkItem }; } catch { /* Expected errors. */ }
    return { code, stdout, stderr, json };
  } finally {
    vi.restoreAllMocks();
  }
}

describe('dirgha work — hosted customer routing', () => {
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dirgha-work-customers-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });
  const items = [item('ENG-1', 'Acme issue', 100, 'Acme'), item('ENG-2', 'Beta issue', 250, 'Beta'), item('ENG-3', 'Unknown', null, 'Unknown')];

  it('filters, sorts and rejects unsupported customer filters', async () => {
    const provider: WorkItemProvider = {
      source: 'linear',
      list: async () => items,
      get: async () => items[0]!,
      create: async () => items[0]!,
      update: async () => items[0]!,
      comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({
      createProvider: (options) => options.source === 'linear' ? provider : createWorkItemProvider(options),
    });
    const selected = await jsonOutput(cmd, ['list', '--provider', 'linear', '--customer', 'acme', '--json']);
    expect(selected.code, selected.stderr).toBe(0);
    expect(selected.json?.items?.map((work) => work.id)).toEqual(['linear:ENG-1']);
    const important = await jsonOutput(cmd, ['list', '--provider', 'linear', '--important-request', '--json']);
    expect(important.json?.items?.map((work) => work.id)).toEqual(['linear:ENG-1']);
    const sorted = await jsonOutput(cmd, ['list', '--provider', 'linear', '--sort', 'revenue', '--json']);
    expect(sorted.code, sorted.stderr).toBe(0);
    expect(sorted.json?.items?.map((work) => work.externalId)).toEqual(['ENG-2', 'ENG-1', 'ENG-3']);
    const invalid = await jsonOutput(cmd, ['list', '--provider', 'local', '--customer', 'Acme', '--json']);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain('requires Linear');
    const empty = await jsonOutput(cmd, ['list', '--provider', 'linear', '--customer', '--json']);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain('requires an id');
  });

  it('picks from the same enriched list and passes customer context to the agent', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const provider: WorkItemProvider = {
      source: 'linear',
      list: async () => items,
      get: async () => items[0]!,
      create: async () => items[0]!,
      update: async () => items[0]!,
      comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({
      createProvider: () => provider,
      runner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      runCommand: async (_command, options) => {
        envs.push(options.env);
        return { exitCode: 0, stdout: 'Implemented https://github.com/Dirgha-AI/dirgha/pull/70335', stderr: '' };
      },
    });
    const next = await jsonOutput(cmd, ['next', '--provider', 'linear', '--customer', 'Acme', '--json']);
    expect(next.code, next.stderr).toBe(0);
    expect(String(next.stdout)).toContain('ENG-1');
    const result = await jsonOutput(cmd, ['agent', 'linear:ENG-1', '--customer', 'Acme', '--command', 'run', '--apply', '--no-branch', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.json?.work_item?.customerRevenue).toBe(100);
    expect(envs).toHaveLength(1);
    expect(envs[0]?.DIRGHA_WORK_ITEM_CUSTOMER_REVENUE).toBe('100');
    expect(envs[0]?.DIRGHA_WORK_ITEM_PROMPT).toContain('Acme');
    expect(envs[0]?.DIRGHA_WORK_ITEM_CUSTOMER_REQUESTS).toContain('need-ENG-1');
  });

  it('returns no automatic match without writing a plan or running a command', async () => {
    let executed = 0;
    const provider: WorkItemProvider = {
      source: 'linear', list: async () => [items[1]!], get: async () => items[1]!,
      create: async () => items[1]!, update: async () => { executed += 1; return items[1]!; },
      comment: async () => { executed += 1; },
    };
    const cmd = createWorkSubcommand({
      createProvider: () => provider,
      runner: async () => { executed += 1; return { exitCode: 0, stdout: '', stderr: '' }; },
      runCommand: async () => { executed += 1; return { exitCode: 0, stdout: '', stderr: '' }; },
    });
    const result = await jsonOutput(cmd, ['agent', '--customer', 'acme', '--command', 'run']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.json?.item).toBeUndefined();
    expect(result.json?.work_item).toBeUndefined();
    expect(executed).toBe(0);
    expect(await readdir(cwd)).toEqual([]);
  });

  it('automatically selects and projects a matching customer without running a dry-run agent', async () => {
    const provider: WorkItemProvider = {
      source: 'linear', list: async () => [items[2]!, items[0]!], get: async () => items[0]!,
      create: async () => items[0]!, update: async () => items[0]!, comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider });
    const result = await jsonOutput(cmd, ['agent', '--customer', 'acme', '--command', 'run', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.json?.work_item?.externalId).toBe('ENG-1');
    expect(result.json?.work_item?.customerRequests?.[0]?.body).toContain('requested change');
  });

  it('does not run an explicitly selected item that lacks or fails customer filters', async () => {
    let ran = 0;
    const bare = { ...items[0]! };
    delete bare.customerRequests;
    const provider: WorkItemProvider = {
      source: 'linear', list: async () => [bare], get: async () => bare,
      create: async () => bare, update: async () => bare, comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider, runCommand: async () => { ran += 1; return { exitCode: 0, stdout: '', stderr: '' }; } });
    const result = await jsonOutput(cmd, ['agent', 'linear:ENG-1', '--customer', 'Acme', '--command', 'run', '--apply', '--no-branch', '--json']);
    expect(result.code).toBe(1);
    expect(ran).toBe(0);
  });

  it('forwards automatic revenue sorting and preserves enriched reread context', async () => {
    const listOptions: unknown[] = [];
    const getOptions: unknown[] = [];
    const bare = items.map(({ customerRequests: _requests, ...work }) => work);
    const provider: WorkItemProvider = {
      source: 'linear',
      list: async (options) => { listOptions.push(options); return bare; },
      get: async (id, options) => {
        getOptions.push(options);
        return options?.customerContext ? items.find((work) => work.id === id)! : bare.find((work) => work.id === id)!;
      },
      create: async () => items[0]!, update: async () => items[0]!, comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider, runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    const result = await jsonOutput(cmd, ['agent', '--sort', 'revenue', '--command', 'run', '--json']);
    expect(queryWorkItems(bare, { sort: 'revenue', order: 'desc' }).map((work) => work.externalId)).toEqual(['ENG-2', 'ENG-1', 'ENG-3']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.json?.work_item, JSON.stringify(listOptions)).toMatchObject({ externalId: 'ENG-2' });
    expect(result.json?.work_item?.customerRevenue).toBe(250);
    expect(listOptions).toContainEqual(expect.objectContaining({ sort: 'revenue', order: 'desc' }));
    expect(getOptions).toContainEqual({ customerContext: true });
    const applied = await jsonOutput(cmd, ['agent', '--sort', 'revenue', '--command', 'run', '--apply', '--no-branch', '--json']);
    expect(applied.code, applied.stderr).toBe(0);
    expect(applied.json?.work_item?.customerRequests?.[0]?.id).toBe('need-ENG-2');
    expect(applied.json?.work_item?.customerRevenue).toBe(250);
  });

  it('resolves global account ambiguity for show and explicit agent selection', async () => {
    const provider: WorkItemProvider = {
      source: 'linear', list: async () => items, get: async () => items[0]!,
      resolveCustomer: async () => { throw new Error("Customer 'Acme' is ambiguous; use its exact id or external id."); },
      create: async () => items[0]!, update: async () => items[0]!, comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider });
    const shown = await jsonOutput(cmd, ['show', 'linear:ENG-1', '--customer', 'Acme', '--json']);
    expect(shown.code).toBe(1);
    expect(shown.stderr).toContain('ambiguous');
    const agent = await jsonOutput(cmd, ['agent', 'linear:ENG-1', '--customer', 'Acme', '--command', 'run']);
    expect(agent.code).toBe(1);
    expect(agent.stderr).toContain('ambiguous');
  });

  it('shows incomplete customer reads in human start and agent output', async () => {
    const selected = { ...items[0]!, customerRequestsTruncated: true };
    let mutations = 0;
    const provider: WorkItemProvider = {
      source: 'linear',
      list: async () => [selected],
      get: async () => selected,
      create: async () => selected,
      update: async () => { mutations += 1; return selected; },
      comment: async () => undefined,
    };
    const runCommand = vi.fn(async () => ({ exitCode: 0, stdout: 'done', stderr: '' }));
    const cmd = createWorkSubcommand({ createProvider: () => provider, runCommand });
    const start = await jsonOutput(cmd, ['start', 'linear:ENG-1']);
    expect(start.code, start.stderr).toBe(0);
    expect(start.stdout).toContain('warning: read cap reached; counts, totals or revenue ordering may be incomplete');
    expect(mutations).toBe(0);
    const dryRun = await jsonOutput(cmd, ['agent', 'linear:ENG-1', '--command', 'run']);
    expect(dryRun.code, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain('warning: read cap reached; counts, totals or revenue ordering may be incomplete');
    expect(runCommand).not.toHaveBeenCalled();
    const applied = await jsonOutput(cmd, ['agent', 'linear:ENG-1', '--command', 'run', '--apply', '--no-branch', '--keep-open']);
    expect(applied.code, applied.stderr).toBe(0);
    expect(applied.stdout).toContain('warning: read cap reached; counts, totals or revenue ordering may be incomplete');
    expect(runCommand).toHaveBeenCalledOnce();
    expect(mutations).toBe(1);
  });

  it('exposes an incomplete customer read in start JSON without performing it on ordinary items', async () => {
    const selected = { ...items[0]!, customerRequestsTruncated: true };
    const provider: WorkItemProvider = {
      source: 'linear', list: async () => [selected], get: async () => selected,
      create: async () => selected, update: async () => selected, comment: async () => undefined,
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider });
    const result = await jsonOutput(cmd, ['start', 'linear:ENG-1', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ dry_run: true, work_item: 'linear:ENG-1', customer_requests_truncated: true });
    const local = createWorkSubcommand();
    expect((await jsonOutput(local, ['new', '--title', 'No hosted requests', '--json'])).code).toBe(0);
    const ordinary = await jsonOutput(local, ['start', 'local-1', '--json']);
    expect(ordinary.code, ordinary.stderr).toBe(0);
    expect(JSON.parse(ordinary.stdout)).not.toHaveProperty('customer_requests_truncated');
  });
});
