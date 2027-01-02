/**
 * Canonical HTTP helpers for provider adapters.
 *
 * The NVIDIA streaming stutter root cause was header duplication: the
 * previous implementation added Content-Type: application/json alongside
 * Accept: application/json, which breaks NIM's SSE response negotiation.
 * Two invariants enforced here eliminate that class of bug:
 *
 *   (i)  Accept declares what the SERVER returns. For SSE streams we
 *        request text/event-stream; for JSON RPC we request application/
 *        json. Never both.
 *   (ii) Content-Type declares what the CLIENT is sending. It is only
 *        attached when there is a body, and only as application/json.
 *
 * All provider adapters route through streamSSE or postJSON. No adapter
 * sets Accept or Content-Type directly; extraHeaders is for custom
 * provider-specific keys (e.g., organisation id) only.
 */

import { ProviderError } from "./iface.js";
import { assertNetworkAllowed } from "./offline.js";

export interface SseRequest {
  url: string;
  apiKey: string;
  /**
   * How the apiKey is presented. `bearer` (default) sends
   * `Authorization: Bearer <apiKey>`. `none` sends no Authorization header at
   * all - for providers that authenticate by URL (Gemini's `?key=`), where a
   * stray `Authorization: Bearer <apikey>` would be read as an OAuth token and
   * rejected.
   */
  auth?: "bearer" | "none";
  body: unknown;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  /** Abort if no bytes received in this many ms (0 = disabled). Default 30s. */
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  providerName: string;
}

export interface JsonRequest extends SseRequest {}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;

function buildSseHeaders(
  apiKey: string,
  hasBody: boolean,
  extra?: Record<string, string>,
  auth: "bearer" | "none" = "bearer",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
  };
  if (auth !== "none") headers.Authorization = `Bearer ${apiKey}`;
  if (hasBody) headers["Content-Type"] = "application/json";
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      const lower = k.toLowerCase();
      if (lower === "accept" || lower === "content-type") continue;
      headers[k] = v;
    }
  }
  return headers;
}

function buildJsonHeaders(
  apiKey: string,
  hasBody: boolean,
  extra?: Record<string, string>,
  auth: "bearer" | "none" = "bearer",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (auth !== "none") headers.Authorization = `Bearer ${apiKey}`;
  if (hasBody) headers["Content-Type"] = "application/json";
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      const lower = k.toLowerCase();
      if (lower === "accept" || lower === "content-type") continue;
      headers[k] = v;
    }
  }
  return headers;
}

interface LinkedSignal {
  signal: AbortSignal;
  /** True when the connect/headers timer fired (never true for an external abort). */
  timedOut: () => boolean;
  /** Stop the connect/headers timer once response headers are in. */
  disarm: () => void;
  cancel: () => void;
}

function linkedSignal(
  timeoutMs: number,
  external?: AbortSignal,
): LinkedSignal {
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;
  const onExternal = () => controller.abort((external as AbortSignal).reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternal, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    disarm: () => {
      if (timer) clearTimeout(timer);
    },
    cancel: () => {
      if (timer) clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternal);
    },
  };
}

/**
 * A provider timeout or a stalled stream is a transient transport failure:
 * retryable, and classified as `timeout` (HTTP 408) so the agent loop backs
 * off and retries instead of ending the run as a user cancellation.
 */
function timeoutError(providerName: string, timeoutMs: number): ProviderError {
  return new ProviderError(
    `Request timed out after ${timeoutMs}ms`,
    providerName,
    408,
    true,
    "PROVIDER_TIMEOUT",
  );
}

/** Query parameter names that carry a credential and never belong in an error. */
const CREDENTIAL_QUERY_PARAM =
  /^(?:key|api[-_]?key|access[-_]?key|token|access[-_]?token|refresh[-_]?token|auth|authorization|secret|client[-_]?secret|password|passwd|sig|signature)$/i;

/**
 * A request URL for error text: userinfo removed and credential-like query
 * parameters dropped, so a key carried in the URL never reaches a user-facing
 * error, log line or copied report. The key is removed, not masked.
 */
export function redactUrlForError(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw.replace(/([?&][^=&#\s]+=)[^&#\s]*/g, "$1[redacted]");
  }
  parsed.username = "";
  parsed.password = "";
  for (const name of [...parsed.searchParams.keys()]) {
    if (CREDENTIAL_QUERY_PARAM.test(name)) parsed.searchParams.delete(name);
  }
  return parsed.toString();
}

/** Strip the request URL and the API key (raw or URL-encoded) from error text. */
function redactErrorText(text: string, url: string, apiKey: string): string {
  let out = url ? text.split(url).join(redactUrlForError(url)) : text;
  for (const secret of new Set([apiKey, apiKey ? encodeURIComponent(apiKey) : ""])) {
    if (secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * POST a body and yield `data: ...` payload strings from a Server-Sent
 * Events response body. Does not attempt JSON parsing; the caller owns
 * per-provider payload semantics.
 */
export async function* streamSSE(req: SseRequest): AsyncIterable<string> {
  assertNetworkAllowed(req.url);
  const hasBody = req.body !== undefined && req.body !== null;
  const headers = buildSseHeaders(req.apiKey, hasBody, req.extraHeaders, req.auth ?? "bearer");
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const linked = linkedSignal(timeoutMs, req.signal);
  const { signal, cancel } = linked;

  let response: Response;
  try {
    response = await fetch(req.url, {
      method: "POST",
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
      signal,
    });
  } catch (err) {
    cancel();
    // A genuine user cancellation propagates unchanged so callers see it as
    // an abort; our own connect/headers timer is a retryable timeout.
    if (req.signal?.aborted) throw err;
    if (linked.timedOut()) throw timeoutError(req.providerName, timeoutMs);
    const msg = redactErrorText((err as Error)?.message ?? String(err), req.url, req.apiKey);
    const hint = /fetch failed|ENOTFOUND|ECONNREFUSED/i.test(msg)
      ? ` — check your internet connection (target: ${redactUrlForError(req.url)})`
      : '';
    throw new ProviderError(`Network error: ${msg}${hint}`, req.providerName, undefined, true);
  }
  // Headers are in. The connect/headers timeout no longer governs the SSE
  // body: byte flow is covered by the stall timeout and the caller's total
  // per-turn budget, so a long but healthy generation is never cut off.
  linked.disarm();

  if (!response.ok) {
    const text = await safeReadText(response);
    cancel();
    if (response.status === 410) {
      const model = (req.body as { model?: string } | null)?.model;
      const label = typeof model === "string" && model ? `Model "${model}"` : "The model";
      throw new ProviderError(
        `${label} has been retired by ${req.providerName} (HTTP 410 Gone). Run \`dirgha models refresh\` and choose a current model id.`,
        req.providerName, 410, false,
      );
    }
    throw new ProviderError(
      `HTTP ${response.status} ${response.statusText}: ${text}`,
      req.providerName,
      response.status,
      isRetryableStatus(response.status),
    );
  }
  if (!response.body) {
    cancel();
    throw new ProviderError("Empty response body", req.providerName);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const stallMs = req.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    for (;;) {
      stallTimer = undefined;
      let result: { value?: Uint8Array; done: boolean };
      if (stallMs > 0) {
        const pendingRead = reader.read();
        // Swallow a late rejection when the stall timer wins the race.
        void pendingRead.catch(() => {});
        result = await Promise.race([
          pendingRead,
          new Promise<never>((_, reject) => {
            stallTimer = setTimeout(
              () =>
                reject(
                  new ProviderError(
                    `Stream stalled: no bytes received in ${stallMs}ms`,
                    req.providerName,
                    408,
                    true,
                  ),
                ),
              stallMs,
            );
          }),
        ]);
      } else {
        result = await reader.read();
      }
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      const { value, done } = result;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line.length === 0) continue;
        if (line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload.length === 0) continue;
        yield payload;
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const payload = tail.slice(5).trim();
      if (payload.length > 0) yield payload;
    }
  } finally {
    cancel();
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

/**
 * One-shot JSON POST. Returns the parsed body. Use only for non-streaming
 * endpoints; streaming completions must go through streamSSE to preserve
 * token-level event fidelity.
 */
export async function postJSON<T>(req: JsonRequest): Promise<T> {
  assertNetworkAllowed(req.url);
  const hasBody = req.body !== undefined && req.body !== null;
  const headers = buildJsonHeaders(req.apiKey, hasBody, req.extraHeaders, req.auth ?? "bearer");
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const linked = linkedSignal(timeoutMs, req.signal);
  const { signal, cancel } = linked;

  let response: Response;
  try {
    response = await fetch(req.url, {
      method: "POST",
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
      signal,
    });
  } catch (err) {
    cancel();
    if (req.signal?.aborted) throw err;
    if (linked.timedOut()) throw timeoutError(req.providerName, timeoutMs);
    const msg = redactErrorText((err as Error)?.message ?? String(err), req.url, req.apiKey);
    const hint = /fetch failed|ENOTFOUND|ECONNREFUSED/i.test(msg)
      ? ` — check your internet connection (target: ${redactUrlForError(req.url)})`
      : '';
    throw new ProviderError(`Network error: ${msg}${hint}`, req.providerName, undefined, true);
  }

  if (!response.ok) {
    const text = await safeReadText(response);
    cancel();
    throw new ProviderError(
      `HTTP ${response.status} ${response.statusText}: ${text}`,
      req.providerName,
      response.status,
      isRetryableStatus(response.status),
    );
  }
  const parsed = (await response.json()) as T;
  cancel();
  return parsed;
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "<body unreadable>";
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}
