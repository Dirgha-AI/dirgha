/**
 * The transport the flow talks through, behind one interface.
 *
 * The token exchange and the JWKS fetch both go through an injected
 * `HttpClient`, so tests drive a real socket with a local IdP while a host can
 * later substitute a proxy or a pinned-fetch implementation. Nothing is logged
 * here: request and response bodies carry tokens.
 */

import { SsoError, asSsoError } from "./errors";

export type HttpMethod = "GET" | "POST";

export interface HttpRequest {
  url: string;
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  /** Default 10 s, matching the control-plane SSO exchange. */
  timeoutMs?: number;
  redirect?: "follow" | "manual";
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  body: string;
  contentType: string;
}

export interface HttpClient {
  send(request: HttpRequest): Promise<HttpResponse>;
}

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "follow" | "manual";
    cache: "no-store";
    credentials: "omit";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}>;

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  if (fetchImpl) return fetchImpl;
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== "function") {
    throw new SsoError("unsupported", "this runtime has no fetch");
  }
  return candidate as FetchLike;
}

export function createFetchHttpClient(options: {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
} = {}): HttpClient {
  const impl = resolveFetch(options.fetchImpl);
  const defaultTimeout = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  return {
    async send(request) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        request.timeoutMs ?? defaultTimeout,
      );
      try {
        const response = await impl(request.url, {
          method: request.method ?? "GET",
          headers: request.headers ?? {},
          body: request.body,
          redirect: request.redirect ?? "follow",
          cache: "no-store",
          credentials: "omit",
          signal: controller.signal,
        });
        return {
          status: response.status,
          ok: response.ok,
          body: await response.text(),
          contentType: response.headers.get("content-type") ?? "",
        };
      } catch (cause) {
        // A timeout and a refused connection are both "we could not reach the
        // provider"; the UI needs that distinction from a provider rejection.
        throw new SsoError("network", "the identity provider was unreachable", cause);
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

/** `application/x-www-form-urlencoded` body for the token and logout endpoints. */
export function formEncode(params: Record<string, string | undefined>): string {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body.set(key, value);
  }
  return body.toString();
}

export function postForm(
  http: HttpClient,
  url: string,
  params: Record<string, string | undefined>,
  timeoutMs?: number,
): Promise<HttpResponse> {
  try {
    return http.send({
      url,
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: formEncode(params),
      timeoutMs,
      redirect: "manual",
    });
  } catch (cause) {
    return Promise.reject(asSsoError(cause, "network"));
  }
}
