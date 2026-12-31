/** Apache-2.0 */
import { describe, expect, it } from 'vitest';
import { createLinearProvider, projectCustomers, workCustomer, workCustomerRequest, workItemToMarkdown } from '../index.js';
import { matchesWorkItemFilter } from '../query.js';
import type { WorkItem } from '../types.js';
import type { LinearCustomerNeed } from '../customers.js';

const accounts = {
  acme: { id: 'customer-acme', name: 'Acme Inc.', slugId: 'acme', externalIds: ['crm-1'], revenue: 100, domains: ['acme.example'], urls: [] },
  beta: { id: 'customer-beta', name: 'Beta Corp.', slugId: 'beta', externalIds: ['CRM-2'], revenue: 250, domains: [], urls: [] },
  zero: { id: 'customer-zero', name: 'Zero Ltd.', slugId: 'zero', externalIds: [], revenue: 0, domains: [], urls: [] },
  unknown: { id: 'customer-unknown', name: 'Unknown Ltd.', slugId: 'unknown', externalIds: [], revenue: null, domains: [], urls: [] },
};

const issues = [
  { id: 'uuid-a', identifier: 'ENG-1', title: 'Acme request', description: '', priority: 1, state: { type: 'unstarted', name: 'Todo' } },
  { id: 'uuid-b', identifier: 'ENG-2', title: 'Beta request', description: '', priority: 2, state: { type: 'backlog', name: 'Backlog' } },
  { id: 'uuid-c', identifier: 'ENG-3', title: 'Unknown account request', description: '', state: { type: 'unstarted', name: 'Todo' } },
  { id: 'uuid-z', identifier: 'ENG-4', title: 'Anonymous and zero revenue requests', description: '', state: { type: 'unstarted', name: 'Todo' } },
  { id: 'uuid-none', identifier: 'ENG-5', title: 'Unassociated issue', description: '', state: { type: 'unstarted', name: 'Todo' } },
];

function need(id: string, issueId: string | undefined, customer?: LinearCustomerNeed['customer'], priority = 0, body = 'Request body'): LinearCustomerNeed {
  return { id, issue: { id: issueId }, customer, priority, body, url: `https://linear.app/acme/request/${id}` };
}

const normalNeeds = [
  need('need-1', 'uuid-a', accounts.acme, 1, 'Please fix this.\nFrom: website (https://customer.example/request/1)'),
  need('need-2', 'uuid-a', accounts.acme),
  need('need-3', 'uuid-a', accounts.zero),
  need('need-4', 'uuid-b', accounts.beta),
  need('need-5', 'uuid-c', accounts.unknown),
  need('need-6', 'uuid-z', accounts.zero),
  need('anonymous', 'uuid-z'),
  need('deleted-issue', undefined, accounts.acme),
];

const issueStatuses: Record<string, { customerCount: number; importantCount: number }> = {
  'uuid-a': { customerCount: 3, importantCount: 1 },
  'uuid-b': { customerCount: 1, importantCount: 0 },
  'uuid-c': { customerCount: 1, importantCount: 0 },
  'uuid-z': { customerCount: 2, importantCount: 0 },
  'uuid-none': { customerCount: 0, importantCount: 0 },
};

interface Call { query: string; variables: Record<string, unknown> }

function fixture(options: { needs?: LinearCustomerNeed[]; customers?: LinearCustomerNeed['customer'][]; issues?: Array<{ id: string; identifier: string; title: string; description: string }> } = {}) {
  const { needs = normalNeeds, customers = Object.values(accounts), issues: issueNodes = issues } = options;
  const calls: Call[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Call;
    calls.push(body);
    if (body.query.includes('query WorkCustomerRequests')) {
      const filter = body.variables.filter as { issue?: { id?: { in?: string[] } } };
      const first = Number(body.variables.first);
      const start = Number(body.variables.after ?? 0);
      const selected = needs.filter((entry) => filter.issue?.id?.in?.includes(entry.issue?.id ?? ''));
      return new Response(JSON.stringify({ data: { customerNeeds: {
        nodes: selected.slice(start, start + first),
        pageInfo: { hasNextPage: start + first < selected.length, endCursor: start + first },
      } } }), { status: 200 });
    }
    if (body.query.includes('query WorkCustomers')) {
      const filter = body.variables.filter as {
        or?: Array<Record<string, unknown>>;
        name?: { containsIgnoreCase?: string; eqIgnoreCase?: string };
      };
      const clauses = filter.or ?? [filter as Record<string, unknown>];
      const matches = customers.filter((customer) => clauses.some((clause) => {
        if (!customer) return false;
        const id = (clause.id as { eq?: string } | undefined)?.eq;
        const name = clause.name as { containsIgnoreCase?: string; eqIgnoreCase?: string } | undefined;
        const external = (clause.externalIds as { some?: { eqIgnoreCase?: string } } | undefined)?.some?.eqIgnoreCase;
        return (id !== undefined && customer.id === id)
          || (name?.containsIgnoreCase !== undefined && customer.name?.toLowerCase().includes(name.containsIgnoreCase.toLowerCase()))
          || (name?.eqIgnoreCase !== undefined && customer.name?.toLowerCase() === name.eqIgnoreCase.toLowerCase())
          || (external !== undefined && customer.externalIds?.some((entry) => entry?.toLowerCase() === external.toLowerCase()));
      }));
      const first = Number(body.variables.first);
      return new Response(JSON.stringify({ data: { customers: { nodes: matches.slice(0, first) } } }), { status: 200 });
    }
    if (body.query.includes('query WorkItems')) {
      const filter = body.variables.filter as {
        customerCount?: { gt?: number; eq?: number };
        customerImportantCount?: { gt?: number; eq?: number };
        needs?: { some?: { customer?: { id?: { eq?: string } } } };
      } | undefined;
      let selected = [...issueNodes];
      const customerId = filter?.needs?.some?.customer?.id?.eq;
      if (customerId) selected = selected.filter((issue) => needs.some((entry) => entry.issue?.id === issue.id && entry.customer?.id === customerId));
      const status = (issue: { id: string }) => issueStatuses[issue.id]!;
      if (filter?.customerCount?.gt !== undefined) selected = selected.filter((issue) => status(issue).customerCount > filter.customerCount!.gt!);
      if (filter?.customerCount?.eq !== undefined) selected = selected.filter((issue) => status(issue).customerCount === filter.customerCount!.eq);
      if (filter?.customerImportantCount?.gt !== undefined) selected = selected.filter((issue) => status(issue).importantCount > filter.customerImportantCount!.gt!);
      if (filter?.customerImportantCount?.eq !== undefined) selected = selected.filter((issue) => status(issue).importantCount === filter.customerImportantCount!.eq);
      const first = Number(body.variables.first);
      const start = Number(body.variables.after ?? 0);
      return new Response(JSON.stringify({ data: { issues: {
        nodes: selected.slice(start, start + first),
        pageInfo: { hasNextPage: start + first < selected.length, endCursor: start + first },
      } } }), { status: 200 });
    }
    const reference = String(body.variables.id ?? '').replace(/^linear:/, '');
    const issue = issueNodes.find((entry) => entry.id === reference || entry.identifier === reference) ?? null;
    return new Response(JSON.stringify({ data: { issue } }), { status: 200 });
  }) as typeof fetch;
  return { calls, provider: createLinearProvider({ apiKey: 'lin_offline_test', fetchImpl }) };
}

describe('Linear customer requests (A11, read-only)', () => {
  it('joins requests, deduplicates revenue and preserves hosted evidence verbatim', async () => {
    const { provider } = fixture();
    const item = await provider.get('linear:ENG-1', { customerContext: true });
    expect(item.customerRequestCount).toBe(3);
    expect(item.customerImportantRequestCount).toBe(1);
    expect(item.customers?.map((customer) => customer.id)).toEqual(['customer-acme', 'customer-zero']);
    expect(item.customerRevenue).toBe(100);
    expect(item.customerRevenueKnown).toBe(true);
    expect(item.customerRequests?.[0]?.body).toContain('Please fix this.\nFrom:');
    expect(item.customerRequestsTruncated).toBeUndefined();
    const markdown = workItemToMarkdown(item);
    expect(markdown).toContain('## Customer requests (Linear, read-only)');
    expect(markdown).toContain('Revenue: 100');
    expect(markdown).toContain('Request need-1 — important');
    expect(markdown).toContain('> Please fix this.');
  });

  it('distinguishes known zero, missing account revenue, and no requests', async () => {
    const { provider } = fixture();
    expect((await provider.get('ENG-4', { customerContext: true })).customerRevenue).toBe(null);
    expect((await provider.get('ENG-4', { customerContext: true })).customerRevenueKnown).toBe(false);
    expect((await provider.get('ENG-3', { customerContext: true })).customerRevenue).toBe(null);
    expect((await provider.get('ENG-5', { customerContext: true })).customerRevenue).toBe(0);
    expect((await provider.get('ENG-5', { customerContext: true })).customerRevenueKnown).toBe(true);
    const zeroOnly = fixture({ needs: [need('zero-only', 'uuid-z', accounts.zero)] });
    expect((await zeroOnly.provider.get('ENG-4', { customerContext: true })).customerRevenue).toBe(0);
  });

  it.each([
    ['acme inc.', 'name'],
    ['customer-acme', 'id'],
    ['CRM-1', 'external id'],
  ])('routes using a unique exact or case-insensitive account %s', async (reference) => {
    const { calls, provider } = fixture();
    const items = await provider.list({ customer: reference });
    expect(items.map((item) => item.externalId)).toEqual(['ENG-1']);
    // Account selection never reduces the request totals to just that account.
    expect(items[0]?.customerRequestCount).toBe(3);
    expect(items[0]?.customerRevenue).toBe(100);
    expect(calls.find((call) => call.query.includes('query WorkCustomers'))?.variables).toMatchObject({
      filter: { or: [
        { id: { eq: reference } },
        { name: { eqIgnoreCase: reference } },
        { externalIds: { some: { eqIgnoreCase: reference } } },
      ] },
    });
    expect(calls.find((call) => call.query.includes('query WorkCustomerRequests'))?.variables)
      .toEqual({ filter: { issue: { id: { in: ['uuid-a'] } } }, first: 100, after: undefined });
  });

  it('rejects missing or ambiguous accounts instead of silently returning every issue', async () => {
    await expect(fixture({ customers: [] }).provider.list({ customer: 'Acme' })).rejects.toThrow('not found');
    await expect(fixture({ customers: [accounts.acme, { ...accounts.acme, name: 'ACME INC.' }] }).provider.list({ customer: 'Acme Inc.' })).rejects.toThrow('ambiguous');
  });

  it('narrows hosted issues by account without reducing their complete request totals', async () => {
    const { calls, provider } = fixture({ issues: [...Array.from({ length: 249 }, (_, index) => ({
      id: `uuid-page-${index + 1}`, identifier: `PAGE-${index + 1}`, title: `Page ${index + 1}`, description: '',
    })), ...issues] });
    const items = await provider.list({ customer: 'customer-acme' });
    expect(items.map((item) => item.externalId)).toEqual(['ENG-1']);
    expect(items[0]?.customerRevenue).toBe(100);
    const issueCalls = calls.filter((call) => call.query.includes('query WorkItems'));
    expect(issueCalls).toHaveLength(1);
    expect(issueCalls[0]?.variables.first).toBe(100);
    expect(issueCalls[0]?.variables.filter).toMatchObject({
      needs: { some: { customer: { id: { eq: 'customer-acme' } } } },
    });
  });

  it('does not widen negative or important-request filters beyond the served page', async () => {
    const { calls, provider } = fixture();
    expect((await provider.list({ hasCustomer: false, limit: 10 })).map((item) => item.externalId)).toEqual(['ENG-5']);
    expect(calls.find((call) => call.query.includes('query WorkItems'))?.variables.first).toBe(10);
  });

  it('uses native negative count fields without broadening false filters', async () => {
    const { calls, provider } = fixture();
    const items = await provider.list({ hasCustomer: false, importantRequests: false, limit: 10 });
    expect((await provider.list({ importantRequests: true, limit: 10 })).map((item) => item.externalId)).toEqual(['ENG-1']);
    expect(items.map((item) => item.id)).toEqual(['linear:ENG-5']);
    expect(calls[0]?.variables).toMatchObject({ first: 10, filter: { customerCount: { eq: 0 }, customerImportantCount: { eq: 0 } } });
  });

  it('sorts known revenue with unknown last in either direction', async () => {
    const { provider } = fixture();
    expect((await provider.list({ sort: 'revenue', order: 'desc', limit: 10 })).map((item) => item.externalId))
      .toEqual(['ENG-2', 'ENG-1', 'ENG-5', 'ENG-4', 'ENG-3']);
    expect((await provider.list({ sort: 'revenue', order: 'asc', limit: 10 })).map((item) => item.externalId))
      .toEqual(['ENG-5', 'ENG-1', 'ENG-2', 'ENG-3', 'ENG-4']);
  });

  it('bounds requests and treats the cap pessimistically as incomplete', async () => {
    const needs = Array.from({ length: 250 }, (_, index) => need(`need-${index}`, 'uuid-a', accounts.acme));
    const { calls, provider } = fixture({ needs });
    const item = await provider.get('ENG-1', { customerContext: true });
    expect(item.customerRequests).toHaveLength(250);
    expect(item.customerRequestsTruncated).toBe(true);
    expect(item.customerRevenue).toBe(null);
    expect(item.customerRevenueKnown).toBe(false);
    expect(calls.filter((call) => call.query.includes('query WorkCustomerRequests'))).toHaveLength(3);
    expect(workItemToMarkdown(item)).toContain('Incomplete:');
  });

  it('keeps unrelated issue reads on the original single-query path', async () => {
    const { calls, provider } = fixture();
    const item = await provider.get('ENG-1');
    expect(item.externalId).toBe('ENG-1');
    expect(item.customerRequests).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('refuses indeterminate positive matches at the complete request-read cap', async () => {
    const needs = Array.from({ length: 250 }, (_, index) => need(`ordinary-${index}`, 'uuid-a', accounts.acme));
    const { provider } = fixture({ needs });
    await expect(provider.list({ customer: 'customer-acme' })).resolves.toHaveLength(1);
    await expect(provider.list({ importantRequests: true, limit: 10 })).rejects.toThrow('indeterminate');
  });

  it('retains decisive matches even when unrelated requests exhaust the read cap', () => {
    const partial = {
      customerRequests: [need('later', 'uuid-a', accounts.acme),
        need('important', 'uuid-a', accounts.acme, 1)].map(workCustomerRequest),
      customerRequestsTruncated: true,
      customerRequestCount: 2,
      customerImportantRequestCount: 1,
    };
    expect(matchesWorkItemFilter(partial as WorkItem, { customer: 'customer-acme', importantRequests: true, hasCustomer: true })).toBe(true);
    expect(() => matchesWorkItemFilter(partial as WorkItem, { customer: 'customer-beta' })).toThrow('indeterminate');
    expect(() => matchesWorkItemFilter({ ...partial, customerImportantRequestCount: 0 } as WorkItem, { importantRequests: true })).toThrow('indeterminate');
    expect(() => matchesWorkItemFilter({ ...partial, customerRequestCount: 0 } as WorkItem, { hasCustomer: false })).toThrow('indeterminate');
  });

  it('resolves an exact account outside the partial-match candidate page', async () => {
    const partialAccounts = Array.from({ length: 12 }, (_, index) => ({
      ...accounts.acme,
      id: `partial-${index}`,
      name: `Acme partner ${index}`,
      externalIds: [],
    }));
    const { provider, calls } = fixture({ customers: [...partialAccounts, accounts.acme] });
    await expect(provider.resolveCustomer?.('Acme Inc.')).resolves.toMatchObject({ id: 'customer-acme' });
    expect(calls.filter((call) => call.query.includes('query WorkCustomers'))).toHaveLength(1);
    await expect(fixture({ customers: [accounts.acme, { ...accounts.beta, name: 'Acme subsidiary' }] })
      .provider.resolveCustomer?.('Acme')).rejects.toThrow('ambiguous');
    await expect(fixture().provider.resolveCustomer?.('cme in')).resolves.toMatchObject({ id: 'customer-acme' });
  });

  it('validates account revenue and IDs instead of silently coercing remote data', () => {
    expect(() => workCustomer({ id: 'customer', name: 'Example', revenue: 0.5 })).toThrow('invalid revenue');
    expect(() => projectCustomers({ customerRequests: [{ id: 'r', priority: 0, customer: { id: 'customer', name: 'Example', externalIds: [], urls: [], domains: [], revenue: 0.5 } }] })).toThrow('Invalid customer revenue');
    expect(projectCustomers({ customerRequests: [{ id: 'r', priority: 0 }] }, true).revenue).toBe(null);
  });
});