/**
 * A fetch that dials a *pre-validated* address instead of letting the runtime
 * resolve the hostname a second time.
 *
 * `resolveSafeFetchTarget` (see `url-guard.ts`) proves a hostname resolves only
 * to public addresses. If the caller then calls `fetch(url)` normally, the
 * runtime resolves the hostname again at connect time, and a rebinding answer
 * can make that second resolution land on a private address. `safeFetch` closes
 * that window: the socket is pinned to an address that already passed the
 * classification, while the original hostname is preserved for TLS SNI and the
 * HTTP `Host` header.
 *
 * Redirects are never followed. The connector talks to a single address with
 * `http`/`https` directly, which does not follow a 3xx; the response is returned
 * with `status`/`location` intact so the caller can fail closed. This matters
 * because these requests carry credentials (bearer tokens, API keys) that must
 * never be forwarded to a host that was not validated.
 */
import * as http from "node:http";
import * as https from "node:https";
import type { Readable } from "node:stream";
import type { SafeFetchTarget } from "./url-guard.js";

/** A response from {@link safeFetch}. The body is buffered; there is no stream. */
export interface SafeFetchResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The `Location` header, when the server sent one (typically on a 3xx). */
  location?: string;
  /** Parse the body as JSON. Throws a {@link SafeFetchError} on malformed JSON. */
  json<T = unknown>(): T;
  /** The body decoded as UTF-8, truncated for safe inclusion in an error message. */
  text(): string;
}

/** Failure of a safe fetch, with a machine-readable {@link SafeFetchError.code}. */
export class SafeFetchError extends Error {
  constructor(
    message: string,
    readonly code:
      | "target_mismatch"
      | "no_addresses"
      | "redirect_refused"
      | "network"
      | "timeout"
      | "aborted"
      | "bad_json",
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

/** True for a redirect status the safe fetch will not follow. */
export function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

/** What a connector receives: the URL (for SNI/Host/path) and the pinned address. */
export interface ConnectorRequest {
  url: URL;
  /** The single validated address the socket must dial. */
  address: { address: string; family: number };
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ConnectorFn = (request: ConnectorRequest) => Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}>;

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Injected for tests. Defaults to a real http/https dial of the pinned address. */
  connector?: ConnectorFn;
}

function hostForUrl(url: URL): string {
  return url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;
}

/**
 * The real connector: a single `http`/`https` request whose DNS lookup is
 * replaced with the validated address. The hostname is kept for TLS SNI and the
 * `Host` header, so certificate validation still checks the name we asked for.
 */
function nodeConnector(request: ConnectorRequest): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const isHttps = request.url.protocol === "https:";
    const transport = isHttps ? https : http;
    const hostname = hostForUrl(request.url);
    const port = request.url.port ? Number(request.url.port) : isHttps ? 443 : 80;
    const pinned = request.address;

    const nodeRequest = transport.request(
      {
        protocol: request.url.protocol,
        hostname,
        port,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers: request.headers,
        servername: isHttps ? hostname : undefined,
        // Pin the socket: ignore the hostname the runtime would resolve and
        // return the address that already passed the SSRF classification.
        lookup: ((_hostname: string, options: unknown, callback: unknown) => {
          const cb = callback as (...args: unknown[]) => void;
          if (options && typeof options === "object" && (options as { all?: boolean }).all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        }) as never,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk as Buffer)));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
        response.on("error", (error) => reject(new SafeFetchError(`response error: ${error.message}`, "network")));
      },
    );

    nodeRequest.on("error", (error: Error) => {
      if (error instanceof SafeFetchError) {
        reject(error);
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      reject(
        new SafeFetchError(
          `safe fetch failed: ${error.message}`,
          code === "ETIMEDOUT" ? "timeout" : "network",
        ),
      );
    });

    if (request.timeoutMs && request.timeoutMs > 0) {
      nodeRequest.setTimeout(request.timeoutMs, () => {
        nodeRequest.destroy(new SafeFetchError(`safe fetch timed out after ${request.timeoutMs}ms`, "timeout"));
      });
    }
    if (request.signal) {
      const onAbort = () => nodeRequest.destroy(new SafeFetchError("safe fetch aborted", "aborted"));
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (request.body !== undefined) nodeRequest.write(request.body);
    nodeRequest.end();
  });
}

/** What a streaming connector receives and returns. */
export type StreamConnectorFn = (request: ConnectorRequest) => Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
}>;

/**
 * The real streaming connector: like {@link nodeConnector} but hands back the
 * unpumped response stream, for SSE. The socket is pinned to the validated
 * address exactly as in the buffered connector.
 */
function nodeStreamConnector(request: ConnectorRequest): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
}> {
  return new Promise((resolve, reject) => {
    const isHttps = request.url.protocol === "https:";
    const transport = isHttps ? https : http;
    const hostname = hostForUrl(request.url);
    const port = request.url.port ? Number(request.url.port) : isHttps ? 443 : 80;
    const pinned = request.address;

    const nodeRequest = transport.request(
      {
        protocol: request.url.protocol,
        hostname,
        port,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers: request.headers,
        servername: isHttps ? hostname : undefined,
        lookup: ((_hostname: string, options: unknown, callback: unknown) => {
          const cb = callback as (...args: unknown[]) => void;
          if (options && typeof options === "object" && (options as { all?: boolean }).all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        }) as never,
      },
      (response) => {
        response.on("error", (error) =>
          response.destroy(new SafeFetchError(`response error: ${error.message}`, "network")),
        );
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          stream: response,
        });
      },
    );

    nodeRequest.on("error", (error: Error) => {
      if (error instanceof SafeFetchError) {
        reject(error);
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      reject(
        new SafeFetchError(
          `safe fetch failed: ${error.message}`,
          code === "ETIMEDOUT" ? "timeout" : "network",
        ),
      );
    });

    if (request.timeoutMs && request.timeoutMs > 0) {
      nodeRequest.setTimeout(request.timeoutMs, () => {
        nodeRequest.destroy(new SafeFetchError(`safe fetch timed out after ${request.timeoutMs}ms`, "timeout"));
      });
    }
    if (request.signal) {
      const onAbort = () => nodeRequest.destroy(new SafeFetchError("safe fetch aborted", "aborted"));
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (request.body !== undefined) nodeRequest.write(request.body);
    nodeRequest.end();
  });
}

/** A streaming response from {@link safeFetchStream}. */
export interface SafeFetchStreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  location?: string;
  /** The unpumped body. The caller owns consumption and cleanup. */
  stream: Readable;
}

/**
 * Like {@link safeFetch} but does not buffer the body: returns the live stream
 * so a Server-Sent-Events client can consume it incrementally. Redirects are
 * again not followed; inspect `status` and fail closed.
 */
export async function safeFetchStream(
  url: string,
  target: SafeFetchTarget,
  options: Omit<SafeFetchOptions, "connector"> & { streamConnector?: StreamConnectorFn } = {},
): Promise<SafeFetchStreamResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SafeFetchError(`safe fetch: cannot parse URL "${url}"`, "target_mismatch");
  }
  if (target.hostname !== parsed.hostname) {
    throw new SafeFetchError(
      `safe fetch: target hostname "${target.hostname}" does not match URL hostname "${parsed.hostname}"`,
      "target_mismatch",
    );
  }
  if (!Array.isArray(target.addresses) || target.addresses.length === 0) {
    throw new SafeFetchError("safe fetch: target has no validated addresses", "no_addresses");
  }

  const connector = options.streamConnector ?? nodeStreamConnector;
  const raw = await connector({
    url: parsed,
    address: target.addresses[0],
    method: options.method ?? "GET",
    headers: options.headers ?? {},
    body: options.body,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  return {
    status: raw.status,
    headers: raw.headers,
    location: typeof raw.headers.location === "string" ? raw.headers.location : undefined,
    stream: raw.stream,
  };
}

function wrapResponse(raw: {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}): SafeFetchResponse {
  const text = (): string => raw.body.toString("utf8").slice(0, 500);
  return {
    status: raw.status,
    headers: raw.headers,
    body: raw.body,
    location: typeof raw.headers.location === "string" ? raw.headers.location : undefined,
    text,
    json<T = unknown>(): T {
      try {
        return JSON.parse(raw.body.toString("utf8")) as T;
      } catch (error) {
        throw new SafeFetchError(
          `response body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          "bad_json",
        );
      }
    },
  };
}

/**
 * Fetch `url`, dialling only `target.addresses`.
 *
 * `target` must come from `resolveSafeFetchTarget(url, ...)`. The hostname in
 * `target` must match `url`; the connector dials `target.addresses[0]`. A 3xx is
 * returned, never followed - callers fail closed with their own error surface
 * (see {@link isRedirectStatus}).
 *
 * @throws SafeFetchError when the target does not match the URL, has no
 *         addresses, or the request fails.
 */
export async function safeFetch(
  url: string,
  target: SafeFetchTarget,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SafeFetchError(`safe fetch: cannot parse URL "${url}"`, "target_mismatch");
  }
  if (target.hostname !== parsed.hostname) {
    throw new SafeFetchError(
      `safe fetch: target hostname "${target.hostname}" does not match URL hostname "${parsed.hostname}"`,
      "target_mismatch",
    );
  }
  if (!Array.isArray(target.addresses) || target.addresses.length === 0) {
    throw new SafeFetchError("safe fetch: target has no validated addresses", "no_addresses");
  }

  const connector = options.connector ?? nodeConnector;
  const raw = await connector({
    url: parsed,
    address: target.addresses[0],
    method: options.method ?? "GET",
    headers: options.headers ?? {},
    body: options.body,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  return wrapResponse(raw);
}
