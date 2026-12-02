/**
 * Remote embedding adapter — POSTs to a user-configured HTTP endpoint.
 *
 * Wire format (request):  { "texts": ["..."] }
 * Wire format (response): { "vectors": [[...384], ...] }
 *
 * 30s timeout per request. 5xx are treated as transient failures and
 * propagate as Errors with a "transient" hint so callers can retry. 4xx
 * throw immediately with the server-supplied message — these are usually
 * config errors (wrong URL, bad auth) that won't fix themselves on retry.
 *
 * The request is dialled through `safeFetch` against a single address that
 * already passed the SSRF classification (see `utils/safe-fetch.ts`), so a
 * second resolution at connect time cannot rebind to a private address. The
 * endpoint carries an `Authorization: Bearer <token>`, so redirects are refused
 * rather than followed — a 3xx must not move that token to an unvalidated host.
 */

import type { EmbeddingAdapter } from "./iface.js";
import { resolveSafeFetchTarget, type DnsLookupFn } from "../utils/url-guard.js";
import { isRedirectStatus, safeFetch, type ConnectorFn } from "../utils/safe-fetch.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface RemoteEmbedderOptions {
  endpoint: string;
  /** Optional bearer token. Sent as `Authorization: Bearer <token>`. */
  bearerToken?: string;
  /** Override the default 30s request timeout. */
  timeoutMs?: number;
  /** Override the pinned-address connector (testing). */
  connector?: ConnectorFn;
  /** Override DNS lookup (testing). */
  lookupFn?: DnsLookupFn;
}

interface RemoteResponse {
  vectors?: number[][];
}

export class RemoteEmbedder implements EmbeddingAdapter {
  readonly provider = "remote" as const;
  private readonly endpoint: string;
  private readonly bearerToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly connector: ConnectorFn | undefined;
  private readonly lookupFn: DnsLookupFn | undefined;

  constructor(opts: RemoteEmbedderOptions) {
    if (!opts.endpoint || typeof opts.endpoint !== "string") {
      throw new Error("RemoteEmbedder: endpoint is required");
    }
    this.endpoint = opts.endpoint;
    this.bearerToken = opts.bearerToken;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connector = opts.connector;
    this.lookupFn = opts.lookupFn;
  }

  async available(): Promise<boolean> {
    // We don't ping in available() — that would add a ~RTT latency on every
    // call. We only assert the endpoint string is non-empty; the next
    // embed() will surface real connectivity issues with a clear error.
    return Boolean(this.endpoint);
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!Array.isArray(texts)) {
      throw new Error("embed(): texts must be an array");
    }
    if (texts.length === 0) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (this.bearerToken) {
        headers["Authorization"] = `Bearer ${this.bearerToken}`;
      }

      // Resolve once and dial the validated address: the hostname is kept for
      // TLS SNI / Host, but the socket target is pinned.
      const target = await resolveSafeFetchTarget(
        this.endpoint,
        this.lookupFn ? { lookupFn: this.lookupFn } : undefined,
      );
      if (target.addresses.length === 0) {
        throw new Error(
          `RemoteEmbedder: endpoint ${this.endpoint} resolved to no addresses (fail-closed)`,
        );
      }

      const res = await safeFetch(this.endpoint, target, {
        method: "POST",
        headers,
        body: JSON.stringify({ texts }),
        signal: controller.signal,
        timeoutMs: this.timeoutMs,
        ...(this.connector ? { connector: this.connector } : {}),
      });

      if (isRedirectStatus(res.status)) {
        throw new Error(
          `RemoteEmbedder: refused redirect (${res.status}${res.location ? ` to ${res.location}` : ""}) from ${this.endpoint}; the Authorization header is not forwarded`,
        );
      }
      if (res.status >= 500) {
        const err = new Error(
          `RemoteEmbedder: transient ${res.status} from ${this.endpoint}: ${res.text()}`,
        ) as Error & { transient?: boolean };
        err.transient = true;
        throw err;
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(
          `RemoteEmbedder: ${res.status} from ${this.endpoint}: ${res.text()}`,
        );
      }

      const json = res.json<RemoteResponse>();
      if (!json || !Array.isArray(json.vectors)) {
        throw new Error(
          "RemoteEmbedder: malformed response — missing vectors[][]",
        );
      }
      if (json.vectors.length !== texts.length) {
        throw new Error(
          `RemoteEmbedder: vector count mismatch — sent ${texts.length}, got ${json.vectors.length}`,
        );
      }
      return json.vectors;
    } finally {
      clearTimeout(timer);
    }
  }
}
