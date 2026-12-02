/**
 * Shared HTTP helper for integration clients. Adds Bearer auth, typed
 * JSON parsing, and consistent error surfaces.
 *
 * Every request is dialled through `safeFetch` against a single address that
 * already passed the SSRF classification (see `utils/safe-fetch.ts`), so a
 * second resolution at connect time cannot rebind to a private address.
 * Redirects are never followed: a 3xx fails closed rather than moving the
 * `Authorization` header to a host that was not validated.
 *
 * `allowPrivateFetch` is an explicit, trusted policy decision — default false.
 * It is the only way to reach loopback/private targets (for a local service),
 * it must be set from a trusted code path, and never from an untrusted request
 * body. The decision is included in the error surface so it is visible in
 * diagnostics.
 */

import { resolveSafeFetchTarget, type DnsLookupFn } from "../utils/url-guard.js";
import {
  isRedirectStatus,
  safeFetch,
  safeFetchStream,
  type ConnectorFn,
  type SafeFetchStreamResponse,
  type StreamConnectorFn,
} from "../utils/safe-fetch.js";

export class IntegrationError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: unknown) {
    super(message);
    this.name = 'IntegrationError';
  }
}

export interface RequestOptions {
  baseUrl: string;
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  token?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Explicit, trusted policy decision to allow private/loopback targets for a
   * local service. Default false. Never set from an untrusted request body.
   */
  allowPrivateFetch?: boolean;
  /** Free-text reason for the policy decision, surfaced in diagnostics. */
  policyReason?: string;
  /** Injected connector (tests). Defaults to a real pinned http/https dial. */
  connector?: ConnectorFn;
  streamConnector?: StreamConnectorFn;
  /** Injected DNS resolver (tests). */
  lookupFn?: DnsLookupFn;
}

function describePolicy(allowPrivateFetch: boolean | undefined, policyReason: string | undefined): string {
  const decision = allowPrivateFetch === true ? 'allow-private' : 'public-only';
  return policyReason ? `${decision}: ${policyReason}` : decision;
}

export async function jsonRequest<T>(opts: RequestOptions): Promise<T> {
  const url = buildUrl(opts.baseUrl, opts.path, opts.query);
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (opts.signal) opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...opts.headers,
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  try {
    const target = await resolveSafeFetchTarget(url, {
      ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
      allowPrivate: opts.allowPrivateFetch === true,
    });
    const res = await safeFetch(url, target, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
      timeoutMs,
      ...(opts.connector ? { connector: opts.connector } : {}),
    });

    if (isRedirectStatus(res.status)) {
      throw new IntegrationError(
        `redirect refused: HTTP ${res.status}${res.location ? ` -> ${res.location}` : ''} [${describePolicy(opts.allowPrivateFetch, opts.policyReason)}]`,
        res.status,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      let body: unknown;
      try {
        body = res.json();
      } catch {
        body = res.text();
      }
      throw new IntegrationError(`HTTP ${res.status}`, res.status, body);
    }
    return res.json<T>();
  } catch (err) {
    if (err instanceof IntegrationError) throw err;
    throw new IntegrationError(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function sseRequest(opts: RequestOptions): Promise<AsyncIterable<string>> {
  const url = buildUrl(opts.baseUrl, opts.path, opts.query);
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    ...opts.headers,
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  // Wire a timeout controller so hung SSE connections don't block forever.
  // Default 60 s; caller can shorten or lengthen via timeoutMs.
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`SSE request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  // Chain any caller-provided signal so Ctrl+C / AbortController still works.
  if (opts.signal) {
    opts.signal.addEventListener('abort', () => controller.abort(opts.signal?.reason), { once: true });
  }

  let response: SafeFetchStreamResponse;
  try {
    const target = await resolveSafeFetchTarget(url, {
      ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
      allowPrivate: opts.allowPrivateFetch === true,
    });
    response = await safeFetchStream(url, target, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
      timeoutMs,
      ...(opts.streamConnector ? { streamConnector: opts.streamConnector } : {}),
    });
  } catch (err) {
    clearTimeout(timer);
    throw new IntegrationError(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (isRedirectStatus(response.status)) {
    clearTimeout(timer);
    response.stream.destroy();
    throw new IntegrationError(
      `redirect refused: HTTP ${response.status}${response.location ? ` -> ${response.location}` : ''} [${describePolicy(opts.allowPrivateFetch, opts.policyReason)}]`,
      response.status,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    clearTimeout(timer);
    response.stream.destroy();
    throw new IntegrationError(`HTTP ${response.status}`, response.status);
  }
  if (!response.stream) {
    clearTimeout(timer);
    throw new IntegrationError('No response body on SSE');
  }

  return (async function* sseIterator(): AsyncIterable<string> {
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      for await (const chunk of response.stream) {
        buffer += decoder.decode(chunk as Buffer, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const raw = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          if (line.startsWith('data:')) yield line.slice(5).trim();
        }
      }
    } finally {
      clearTimeout(timer);
      response.stream.destroy();
    }
  })();
}

function buildUrl(base: string, path: string, query?: RequestOptions['query']): string {
  const url = new URL(path.startsWith('http') ? path : `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}
