/**
 * work/customers.ts — read-only customer-request projections.
 * Linear owns these records; Dirgha never persists this customer database.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  WorkItemError,
  type WorkCustomer,
  type WorkCustomerRequest,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemProvider,
} from './types.js';

export interface LinearCustomerNeed {
  id: string;
  url?: string | null;
  body?: string | null;
  priority: number;
  createdAt?: string | null;
  updatedAt?: string | null;
  customer?: {
    id?: string | null;
    name?: string | null;
    slugId?: string | null;
    externalIds?: Array<string | null> | null;
    revenue?: number | null;
    urls?: Array<string | null> | null;
    domains?: Array<string | null> | null;
    logoUrl?: string | null;
    approximateNeedCount?: number | null;
  } | null;
  issue?: { id?: string | null; identifier?: string | null } | null;
}

export interface CustomerProjection {
  customers: WorkCustomer[];
  requestCount: number;
  importantRequestCount: number;
  revenue: number | null;
  revenueKnown: boolean;
  requestTruncated: boolean;
}

export function normalizeCustomerQuery(value: string | boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new WorkItemError('--customer requires an id, name, or external id.');
  }
  const query = value.trim();
  if (query.length > 256 || /[\u0000-\u001f\u007f]/.test(query)) {
    throw new WorkItemError('--customer must be at most 256 printable characters.');
  }
  return query;
}

export function workCustomer(customer: NonNullable<LinearCustomerNeed['customer']>): WorkCustomer {
  const id = customer.id?.trim();
  const name = customer.name?.trim();
  if (!id || !name) throw new WorkItemError('Linear returned a customer without a valid id and name.');
  if (customer.revenue !== undefined && customer.revenue !== null
      && (!Number.isSafeInteger(customer.revenue) || customer.revenue < 0)) {
    throw new WorkItemError(`Linear returned invalid revenue for customer '${id}'.`);
  }
  const urls = (customer.urls ?? []).filter((url): url is string => typeof url === 'string' && url.length > 0);
  if (customer.logoUrl) urls.push(customer.logoUrl);
  return {
    id,
    name,
    slug: customer.slugId?.trim() || undefined,
    externalIds: (customer.externalIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0),
    revenue: customer.revenue ?? undefined,
    domains: (customer.domains ?? []).filter((domain): domain is string => typeof domain === 'string' && domain.length > 0),
    urls,
    approximateRequestCount: typeof customer.approximateNeedCount === 'number' ? customer.approximateNeedCount : undefined,
  };
}

export function workCustomerRequest(need: LinearCustomerNeed): WorkCustomerRequest {
  if (!need.id.trim() || !Number.isInteger(need.priority) || need.priority < 0 || need.priority > 1) {
    throw new WorkItemError('Linear returned a customer request with an invalid id or priority.');
  }
  return {
    id: need.id,
    url: need.url ?? undefined,
    body: need.body ?? undefined,
    priority: need.priority === 1 ? 1 : 0,
    customer: need.customer ? workCustomer(need.customer) : undefined,
    createdAt: need.createdAt ?? undefined,
    updatedAt: need.updatedAt ?? undefined,
  };
}

/** Join requests per issue. Repeated requests never duplicate account revenue. */
export function projectCustomers(
  item: Pick<WorkItem, 'customerRequests'>,
  requestTruncated = false,
): CustomerProjection {
  const requests = item.customerRequests ?? [];
  const accounts = new Map<string, WorkCustomer>();
  let knownRevenue = 0;
  let hasUnknownRevenue = requestTruncated;
  for (const request of requests) {
    const customer = request.customer;
    // An anonymous need has no associated revenue. It must not be reported as zero.
    if (!customer) {
      hasUnknownRevenue = true;
      continue;
    }
    if (!customer.id.trim()) throw new WorkItemError('Linear returned a customer request with an empty account id.');
    if (!accounts.has(customer.id)) {
      accounts.set(customer.id, customer);
      if (customer.revenue === undefined) {
        hasUnknownRevenue = true;
      } else {
        if (!Number.isSafeInteger(customer.revenue) || customer.revenue < 0) {
          throw new WorkItemError(`Invalid customer revenue for account '${customer.id}'.`);
        }
        knownRevenue += customer.revenue;
      }
    }
  }
  if (!Number.isSafeInteger(knownRevenue)) throw new WorkItemError('Customer revenue exceeds the safe integer range.');
  return {
    customers: [...accounts.values()].sort((a, b) => a.id.localeCompare(b.id)),
    requestCount: requests.length,
    importantRequestCount: requests.filter((request) => request.priority === 1).length,
    revenue: hasUnknownRevenue ? null : knownRevenue,
    revenueKnown: !hasUnknownRevenue,
    requestTruncated,
  };
}

export function customerMatches(customer: WorkCustomer | undefined, query: string): boolean {
  if (!customer) return false;
  const needle = query.toLowerCase();
  return customer.name.toLowerCase().includes(needle)
    || [customer.id, customer.slug, ...(customer.externalIds ?? [])]
      .some((value) => value?.toLowerCase() === needle);
}

/** A capped join cannot prove a negative, although positive evidence is decisive. */
export function assertDeterminateCustomerMatch(
  item: WorkItem,
  filter: Pick<WorkItemFilter, 'customer' | 'hasCustomer' | 'importantRequests'>,
): void {
  if (!item.customerRequestsTruncated) return;
  const accounts = item.customers ?? item.customerRequests?.flatMap((request) => request.customer ? [request.customer] : []) ?? [];
  const hasPositiveAccount = filter.customer !== undefined
    && accounts.some((customer) => customerMatches(customer, filter.customer!));
  const indeterminate = (filter.customer !== undefined && !hasPositiveAccount)
    || (filter.hasCustomer !== undefined && item.customerRequestCount === 0)
    || (filter.importantRequests !== undefined && item.customerImportantRequestCount === 0);
  if (indeterminate) {
    throw new WorkItemError(
      'Customer/request matching is indeterminate because the request join is incomplete. Cannot safely apply customer filters without positive evidence.',
    );
  }
}

/** Resolve hosted selector ambiguity before applying a filter to one item. */
export async function resolveWorkItemCustomerFilter(
  provider: Pick<WorkItemProvider, 'resolveCustomer'>,
  filter: WorkItemFilter = {},
): Promise<WorkItemFilter> {
  if (filter.customer === undefined || !provider.resolveCustomer) return filter;
  const customer = await provider.resolveCustomer(filter.customer);
  return { ...filter, customer: customer.id };
}
