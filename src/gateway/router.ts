/**
 * Ordered provider cascade for the gateway: tries providers in configured
 * order, retries 429/5xx/network failures up to a bounded attempt count, skips
 * providers that are cooling down, and never retries 4xx auth/request errors.
 * Transport, clock, and sleep are injected so tests stay deterministic.
 */

import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import {
  DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
  isLoopbackHostname,
  normalizeHostname,
  resolveAndValidateUpstreamHost,
  validateUpstreamBaseUrl,
  type HostLookup,
  type UpstreamUrlOptions,
} from "./security.js";

export interface RoutedProvider {
  id: string;
  baseUrl: string;
}

export interface RoutedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | Buffer;
  signal?: AbortSignal;
}

export interface RoutedResponse {
  statusCode?: number;
  headers: Record<string, string | string[] | undefined>;
  destroy(error?: Error): unknown;
}

export type ProviderTransport<TResponse extends RoutedResponse> = (
  provider: RoutedProvider,
  request: RoutedRequest,
) => Promise<TResponse>;

export interface ProviderRouterOptions<TResponse extends RoutedResponse> {
  providers: RoutedProvider[];
  transport?: ProviderTransport<TResponse>;
  maxAttempts?: number;
  retryStatuses?: readonly number[];
  failureThreshold?: number;
  cooldownMs?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  lookup?: HostLookup;
}

export type ProviderRouterErrorKind = "network" | "http_status" | "no_healthy_provider";

export class ProviderRouterError extends Error {
  readonly kind: ProviderRouterErrorKind;
  readonly attempts: number;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly retryAfter?: string;
  constructor(
    kind: ProviderRouterErrorKind,
    message: string,
    options: { attempts: number; statusCode?: number; providerId?: string; retryAfter?: string; cause?: unknown },
  ) {
    super(message);
    this.name = "ProviderRouterError";
    this.kind = kind;
    this.attempts = options.attempts;
    this.statusCode = options.statusCode;
    this.providerId = options.providerId;
    this.retryAfter = options.retryAfter;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export interface RoutedResult<TResponse extends RoutedResponse> {
  provider: RoutedProvider;
  response: TResponse;
  attempts: number;
}

interface ProviderHealth {
  failures: number;
  cooldownUntil: number;
}

const DEFAULT_RETRY_STATUSES = [429, 500, 502, 503, 504] as const;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_BACKOFF_MS = 100;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDefaultTransport<TResponse extends RoutedResponse>(
  options: {
    timeoutMs: number;
    allowPrivateNetwork?: boolean;
    lookup?: HostLookup;
  },
): ProviderTransport<TResponse> {
  return async (provider, request) => {
    const baseUrl = validateUpstreamBaseUrl(provider.baseUrl, {
      allowPrivateNetwork: options.allowPrivateNetwork,
    });
    const url = new URL(request.path, baseUrl);
    if (url.origin !== baseUrl.origin || !request.path.startsWith("/")) {
      throw new Error("Routed request path must stay on the configured provider origin.");
    }
    const hostname = normalizeHostname(url.hostname);
    let pinnedLookup: ((host: string, opts: any, cb: any) => void) | undefined;
    if (!isIP(hostname) && !isLoopbackHostname(hostname)) {
      const addresses = await resolveAndValidateUpstreamHost(
        url,
        { allowPrivateNetwork: options.allowPrivateNetwork },
        options.lookup,
      );
      pinnedLookup = (_host, lookupOptions, callback) => {
        const family = typeof lookupOptions === "object" && lookupOptions?.family ? lookupOptions.family : 0;
        if (typeof lookupOptions === "object" && lookupOptions?.all) {
          callback(null, addresses);
          return;
        }
        const chosen = addresses.find((entry) => family === 0 || entry.family === family) ?? addresses[0];
        callback(null, chosen.address, chosen.family);
      };
    }

    const bodyBuffer = Buffer.isBuffer(request.body) ? request.body : Buffer.from(request.body, "utf8");
    const headers: Record<string, string> = { ...request.headers };
    if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(bodyBuffer.length);
    }
    const transport = url.protocol === "https:" ? https : http;

    return await new Promise<TResponse>((resolve, reject) => {
      const clientReq = transport.request(
        url,
        {
          method: request.method,
          headers,
          ...(pinnedLookup ? { lookup: pinnedLookup as any } : {}),
        },
        (upstreamRes) => resolve(upstreamRes as unknown as TResponse),
      );
      clientReq.setTimeout(options.timeoutMs, () => {
        clientReq.destroy(new Error("Upstream request timed out."));
      });
      if (request.signal) {
        if (request.signal.aborted) {
          clientReq.destroy(new Error("Upstream request aborted by client."));
          return;
        }
        const onAbort = (): void => {
          clientReq.destroy(new Error("Upstream request aborted by client."));
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        clientReq.once("close", () => request.signal?.removeEventListener("abort", onAbort));
      }
      clientReq.on("error", reject);
      clientReq.end(bodyBuffer);
    });
  };
}

export class ProviderRouter<TResponse extends RoutedResponse = RoutedResponse> {
  private readonly providers: RoutedProvider[];
  private readonly transport: ProviderTransport<TResponse>;
  private readonly maxAttempts: number;
  private readonly retryStatuses: ReadonlySet<number>;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly backoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly health = new Map<string, ProviderHealth>();

  constructor(options: ProviderRouterOptions<TResponse>) {
    if (!Array.isArray(options.providers) || options.providers.length === 0) {
      throw new Error("ProviderRouter requires at least one provider.");
    }
    const seen = new Set<string>();
    for (const provider of options.providers) {
      if (!provider.id || seen.has(provider.id)) {
        throw new Error("ProviderRouter provider ids must be non-empty and unique.");
      }
      seen.add(provider.id);
      validateUpstreamBaseUrl(provider.baseUrl, { allowPrivateNetwork: options.allowPrivateNetwork });
    }
    this.providers = options.providers.map((provider) => ({ id: provider.id, baseUrl: provider.baseUrl }));
    const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
    this.transport = options.transport ?? createDefaultTransport<TResponse>({
      timeoutMs,
      allowPrivateNetwork: options.allowPrivateNetwork,
      lookup: options.lookup,
    });
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    this.retryStatuses = new Set(options.retryStatuses ?? DEFAULT_RETRY_STATUSES);
    this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD));
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    this.backoffMs = Math.max(0, options.backoffMs ?? DEFAULT_BACKOFF_MS);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  /** Snapshot of provider ordering and cooldown state (for health/diagnostics). */
  describeProviders(): Array<{ id: string; baseUrl: string; healthy: boolean; failures: number }> {
    const now = this.now();
    return this.providers.map((provider) => {
      const health = this.health.get(provider.id);
      return {
        id: provider.id,
        baseUrl: provider.baseUrl,
        healthy: !health || health.cooldownUntil <= now,
        failures: health?.failures ?? 0,
      };
    });
  }

  async send(request: RoutedRequest): Promise<RoutedResult<TResponse>> {
    const attemptedIds = new Set<string>();
    let lastStatus: number | undefined;
    let lastProviderId: string | undefined;
    let lastRetryAfter: string | undefined;
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (request.signal?.aborted) {
        throw new ProviderRouterError("network", "Upstream request aborted by client.", {
          attempts: attempt - 1,
          providerId: lastProviderId,
        });
      }
      const provider = this.selectProvider(attemptedIds);
      if (!provider) {
        if (attempt === 1) {
          throw new ProviderRouterError("no_healthy_provider", "No healthy upstream provider is available.", {
            attempts: 0,
          });
        }
        break;
      }
      attemptedIds.add(provider.id);
      lastProviderId = provider.id;
      if (attempt > 1) {
        await this.sleep(this.backoffMs * Math.pow(2, attempt - 2));
      }

      let response: TResponse;
      try {
        response = await this.transport(provider, request);
      } catch (error) {
        lastError = error;
        this.recordFailure(provider.id);
        if (attempt < this.maxAttempts && this.hasSelectableProvider(attemptedIds)) continue;
        if (attempt < this.maxAttempts && this.hasAnyHealthyProvider()) continue;
        throw new ProviderRouterError("network", `Upstream provider '${provider.id}' failed.`, {
          attempts: attempt,
          providerId: provider.id,
          cause: error,
        });
      }

      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 400) {
        this.recordSuccess(provider.id);
        return { provider, response, attempts: attempt };
      }
      if (!this.retryStatuses.has(status) && status !== 0) {
        // Non-retryable 4xx (e.g. auth/validation): return it to the caller for
        // sanitized handling and do not mark the provider unhealthy.
        this.recordSuccess(provider.id);
        return { provider, response, attempts: attempt };
      }

      lastStatus = status;
      const retryAfterHeader = response.headers["retry-after"];
      lastRetryAfter = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
      this.recordFailure(provider.id);
      try {
        response.destroy();
      } catch {
        // Best effort: the failed response is discarded before failover.
      }
      if (attempt < this.maxAttempts) {
        if (this.hasSelectableProvider(attemptedIds) || this.hasAnyHealthyProvider()) continue;
      }
      throw new ProviderRouterError(
        "http_status",
        `Upstream provider '${provider.id}' returned retryable status ${status}.`,
        { attempts: attempt, statusCode: status, providerId: provider.id, retryAfter: lastRetryAfter },
      );
    }

    if (lastStatus !== undefined) {
      throw new ProviderRouterError(
        "http_status",
        `Upstream providers failed after ${this.maxAttempts} attempts.`,
        { attempts: this.maxAttempts, statusCode: lastStatus, providerId: lastProviderId, retryAfter: lastRetryAfter },
      );
    }
    throw new ProviderRouterError("network", `Upstream providers failed after ${this.maxAttempts} attempts.`, {
      attempts: this.maxAttempts,
      providerId: lastProviderId,
      cause: lastError,
    });
  }

  private isHealthy(providerId: string, now: number): boolean {
    const health = this.health.get(providerId);
    return !health || health.cooldownUntil <= now;
  }

  private selectProvider(attemptedIds: ReadonlySet<string>): RoutedProvider | undefined {
    const now = this.now();
    const unattempted = this.providers.find((provider) => !attemptedIds.has(provider.id) && this.isHealthy(provider.id, now));
    if (unattempted) return unattempted;
    // All providers were attempted at least once; allow a retry only when a
    // provider is still healthy (failureThreshold has not cooled it down).
    return this.providers.find((provider) => this.isHealthy(provider.id, now));
  }

  private hasSelectableProvider(attemptedIds: ReadonlySet<string>): boolean {
    const now = this.now();
    return this.providers.some((provider) => !attemptedIds.has(provider.id) && this.isHealthy(provider.id, now));
  }

  private hasAnyHealthyProvider(): boolean {
    const now = this.now();
    return this.providers.some((provider) => this.isHealthy(provider.id, now));
  }

  private recordSuccess(providerId: string): void {
    this.health.set(providerId, { failures: 0, cooldownUntil: 0 });
  }

  private recordFailure(providerId: string): void {
    const previous = this.health.get(providerId) ?? { failures: 0, cooldownUntil: 0 };
    const failures = previous.failures + 1;
    const cooldownUntil = failures >= this.failureThreshold ? this.now() + this.cooldownMs : 0;
    this.health.set(providerId, { failures, cooldownUntil });
  }
}

export function createProviderRouter<TResponse extends RoutedResponse = RoutedResponse>(
  options: ProviderRouterOptions<TResponse>,
): ProviderRouter<TResponse> {
  return new ProviderRouter(options);
}

export type { UpstreamUrlOptions };
