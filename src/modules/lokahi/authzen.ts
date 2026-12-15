/**
 * AuthZEN Access Evaluation transport for the Lokahi module adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface AuthZenSubject {
  readonly type: string;
  readonly id: string;
}

export interface AuthZenAction {
  readonly name: string;
  readonly properties: unknown;
}

export interface AuthZenResource {
  readonly type: string;
  readonly id: string;
}

export interface AuthZenEvaluationRequest {
  readonly subject: AuthZenSubject;
  readonly action: AuthZenAction;
  readonly resource: AuthZenResource;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface AuthZenEvaluationResponse {
  readonly decision: boolean;
  readonly context: Readonly<Record<string, unknown>>;
}

export interface HttpLokahiBackendOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

function assertBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Lokahi baseUrl must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Lokahi baseUrl must use HTTP or HTTPS");
  }
  if (url.username || url.password) throw new Error("Lokahi baseUrl must not contain credentials");
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "http:" && !loopback) {
    throw new Error("Lokahi HTTP is allowed only on loopback; use HTTPS for remote deployments");
  }
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createHttpLokahiBackend(options: HttpLokahiBackendOptions) {
  const baseUrl = assertBaseUrl(options.baseUrl);
  if (typeof options.token !== "string" || options.token.trim().length === 0) {
    throw new Error("Lokahi bearer token is required");
  }
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async evaluate(
      request: AuthZenEvaluationRequest,
      signal?: AbortSignal,
    ): Promise<AuthZenEvaluationResponse> {
      const endpoint = new URL("/access/v1/evaluation", baseUrl);
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.token}`,
          "x-request-id": String(request.context?.actionId ?? "dirgha-action"),
        },
        body: JSON.stringify(request),
        signal,
      });
      if (!response.ok) {
        throw new Error(`Lokahi AuthZEN evaluation failed with HTTP ${response.status}`);
      }
      const document: unknown = await response.json();
      if (!isRecord(document) || typeof document.decision !== "boolean" || !isRecord(document.context)) {
        throw new Error("Lokahi AuthZEN response is malformed");
      }
      return {
        decision: document.decision,
        context: document.context,
      };
    },

    async health(signal?: AbortSignal): Promise<{ healthy: boolean; message?: string }> {
      const endpoint = new URL("/healthz", baseUrl);
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { authorization: `Bearer ${options.token}` },
        signal,
      });
      return response.ok
        ? { healthy: true }
        : { healthy: false, message: `Lokahi health returned HTTP ${response.status}` };
    },
  };
}
