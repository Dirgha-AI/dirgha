/**
 * Fetch-backed transport and its header contract.
 *
 * The server dedupes on `Idempotency-Key`; `X-Request-Hash` lets it reject a
 * key reused for different content. Both travel on every attempt, including
 * retries after an app restart.
 */

import type { OutboxHttpResponse, OutboxSendRequest, OutboxTransport } from "./types";

export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const REQUEST_HASH_HEADER = "X-Request-Hash";
export const ATTEMPT_HEADER = "X-Outbox-Attempt";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Seconds or an HTTP date; anything else is ignored. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1_000));
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;
  const contentType = response.headers.get("content-type") ?? "";
  try {
    if (contentType.includes("application/json")) return await response.json();
    const text = await response.text();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

export function createFetchTransport(fetchImpl?: FetchLike): OutboxTransport {
  return {
    async send(request: OutboxSendRequest): Promise<OutboxHttpResponse> {
      const fetcher = fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
      if (!fetcher) throw new Error("No fetch implementation available");
      const headers: Record<string, string> = {
        [IDEMPOTENCY_HEADER]: request.idempotencyKey,
        [REQUEST_HASH_HEADER]: request.requestHash,
        [ATTEMPT_HEADER]: String(request.attempt),
        Accept: "application/json",
      };
      if (request.body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetcher(request.url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      });
      return {
        status: response.status,
        body: await readBody(response),
        retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
      };
    },
  };
}
