/**
 * HTTP adapter: drives a local Savvy engine API.
 *
 * Security invariant: the base URL must be loopback (localhost, 127.0.0.1
 * or ::1). A non-local endpoint is refused at construction unless the
 * caller explicitly opts in with `allowNonLocalEndpoints: true`. Credentials
 * embedded in the URL are always refused, and an optional bearer token is
 * never echoed into error reasons.
 *
 * Contract (documented in docs/savvy/SURFACES.md):
 *   GET  /health
 *   GET  /capabilities
 *   POST /v1/tasks                       {intent, target?, taskId?}
 *   GET  /v1/tasks/:id
 *   POST /v1/tasks/:id/pause
 *   POST /v1/tasks/:id/stop
 *   POST /v1/tasks/:id/inject            {text}
 *   POST /v1/tasks/:id/respond           {approvalId, decision}
 *   GET  /v1/tasks/:id/events?after=<n>
 *   GET  /v1/tasks/:id/screenshots
 */

import {
  SavvyBridgeError,
  assertIdentifier,
  assertText,
  parseCapabilities,
  parseTaskEvent,
  parseTaskScreenshot,
  parseTaskSnapshot,
  type SavvyHealth,
  type SavvyTaskClient,
  type TaskEvent,
  type TaskScreenshot,
  type TaskSnapshot,
} from "./contract.js";
import { redactTaskEvents, redactText } from "./redact.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:8765";
const DEFAULT_TIMEOUT_MS = 120_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface FetchLike {
  (
    url: string,
    init: {
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    },
  ): Promise<FetchResponseLike>;
}

export interface HttpAdapterOptions {
  baseUrl?: string;
  token?: string;
  allowNonLocalEndpoints?: boolean;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

export interface ResolvedEndpoint {
  origin: string;
  baseUrl: string;
  loopback: boolean;
}

/** Validate an endpoint URL; throws `invalid_endpoint` when it is refused. */
export function resolveSavvyEndpoint(
  rawBaseUrl: string,
  options: { allowNonLocalEndpoints?: boolean } = {},
): ResolvedEndpoint {
  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    throw new SavvyBridgeError("invalid_endpoint", `not a valid URL: ${rawBaseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SavvyBridgeError(
      "invalid_endpoint",
      `unsupported protocol ${url.protocol}; use http or https`,
    );
  }
  if (url.username || url.password) {
    throw new SavvyBridgeError(
      "invalid_endpoint",
      "credentials in the endpoint URL are not allowed; use the token option",
    );
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (!loopback && options.allowNonLocalEndpoints !== true) {
    throw new SavvyBridgeError(
      "invalid_endpoint",
      `refusing non-local Savvy endpoint ${url.hostname}; set allowNonLocalEndpoints to opt in`,
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  return {
    origin: url.origin,
    baseUrl: `${url.origin}${path}`,
    loopback,
  };
}

function excerpt(text: string, limit = 300): string {
  const cleaned = redactText(text).trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

export class SavvyHttpAdapter implements SavvyTaskClient {
  private readonly endpoint: ResolvedEndpoint;
  private readonly token: string | undefined;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: HttpAdapterOptions = {}) {
    this.endpoint = resolveSavvyEndpoint(options.baseUrl ?? DEFAULT_BASE_URL, {
      allowNonLocalEndpoints: options.allowNonLocalEndpoints,
    });
    this.token = options.token;
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof this.fetchFn !== "function") {
      throw new SavvyBridgeError("engine_unavailable", "no fetch implementation available");
    }
  }

  get baseUrl(): string {
    return this.endpoint.baseUrl;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const url = `${this.endpoint.baseUrl}${path}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: FetchResponseLike;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (controller.signal.aborted) {
        throw new SavvyBridgeError("timeout", `Savvy engine at ${this.endpoint.origin} timed out`);
      }
      throw new SavvyBridgeError(
        "engine_unavailable",
        `Savvy engine unreachable at ${this.endpoint.origin}: ${excerpt(reason, 160)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    if (!response.ok) {
      if (response.status === 404) {
        throw new SavvyBridgeError("not_found", `Savvy API returned 404 for ${path}`);
      }
      const detail = excerpt(text);
      throw new SavvyBridgeError(
        "http_error",
        `Savvy API ${method} ${path} returned ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (text.trim().length === 0) {
      return { status: response.status, json: null };
    }
    try {
      return { status: response.status, json: JSON.parse(text) };
    } catch {
      throw new SavvyBridgeError(
        "invalid_response",
        `Savvy API ${method} ${path} returned invalid JSON: ${excerpt(text, 160)}`,
      );
    }
  }

  async health(): Promise<SavvyHealth> {
    try {
      const { json } = await this.request("GET", "/health");
      const record =
        typeof json === "object" && json !== null
          ? (json as Record<string, unknown>)
          : {};
      if (record.ok === false) {
        return {
          available: false,
          reason:
            typeof record.reason === "string"
              ? redactText(record.reason)
              : "Savvy engine reported not ready",
          engine: typeof record.engine === "string" ? record.engine : null,
          version: typeof record.version === "string" ? record.version : null,
        };
      }
      return {
        available: true,
        reason: null,
        engine: typeof record.engine === "string" ? record.engine : "savvy",
        version: typeof record.version === "string" ? record.version : null,
      };
    } catch (cause) {
      if (cause instanceof SavvyBridgeError) {
        return { available: false, reason: cause.reason, engine: null, version: null };
      }
      return {
        available: false,
        reason: cause instanceof Error ? cause.message : String(cause),
        engine: null,
        version: null,
      };
    }
  }

  async capabilities() {
    const { json } = await this.request("GET", "/capabilities");
    return parseCapabilities(json);
  }

  private taskPath(taskId: string, suffix = ""): string {
    return `/v1/tasks/${encodeURIComponent(assertIdentifier(taskId, "taskId"))}${suffix}`;
  }

  async startTask(input: { intent: string; target?: string; taskId?: string }): Promise<TaskSnapshot> {
    const body: Record<string, string> = { intent: assertText(input.intent, "intent") };
    if (input.target !== undefined) body.target = assertIdentifier(input.target, "target");
    if (input.taskId !== undefined) body.taskId = assertIdentifier(input.taskId, "taskId");
    const { json } = await this.request("POST", "/v1/tasks", body);
    return parseTaskSnapshot(json);
  }

  async pause(taskId: string): Promise<TaskSnapshot> {
    const { json } = await this.request("POST", this.taskPath(taskId, "/pause"));
    return parseTaskSnapshot(json);
  }

  async stop(taskId: string): Promise<TaskSnapshot> {
    const { json } = await this.request("POST", this.taskPath(taskId, "/stop"));
    return parseTaskSnapshot(json);
  }

  async status(taskId: string): Promise<TaskSnapshot> {
    const { json } = await this.request("GET", this.taskPath(taskId));
    return parseTaskSnapshot(json);
  }

  async inject(input: { taskId: string; text: string }): Promise<TaskSnapshot> {
    const { json } = await this.request("POST", this.taskPath(input.taskId, "/inject"), {
      text: assertText(input.text, "text"),
    });
    return parseTaskSnapshot(json);
  }

  async respond(input: { taskId: string; approvalId: string; decision: string }): Promise<TaskSnapshot> {
    if (input.decision !== "approve" && input.decision !== "deny") {
      throw new SavvyBridgeError(
        "unsupported",
        `respond decision must be approve or deny, got ${input.decision}`,
      );
    }
    const { json } = await this.request("POST", this.taskPath(input.taskId, "/respond"), {
      approvalId: assertIdentifier(input.approvalId, "approvalId"),
      decision: input.decision,
    });
    return parseTaskSnapshot(json);
  }

  async events(taskId: string, options: { after?: number } = {}): Promise<TaskEvent[]> {
    const query =
      typeof options.after === "number" && Number.isFinite(options.after)
        ? `?after=${encodeURIComponent(String(Math.trunc(options.after)))}`
        : "";
    const { json } = await this.request("GET", this.taskPath(taskId, `/events${query}`));
    const record = (json ?? {}) as { events?: unknown };
    if (!Array.isArray(record.events)) {
      throw new SavvyBridgeError("invalid_response", "events reply has no events array");
    }
    return redactTaskEvents(record.events.map((item) => parseTaskEvent(item)));
  }

  async screenshots(taskId: string): Promise<TaskScreenshot[]> {
    const { json } = await this.request("GET", this.taskPath(taskId, "/screenshots"));
    const record = (json ?? {}) as { screenshots?: unknown };
    if (!Array.isArray(record.screenshots)) {
      throw new SavvyBridgeError(
        "invalid_response",
        "screenshots reply has no screenshots array",
      );
    }
    return record.screenshots.map((item) => parseTaskScreenshot(item));
  }
}
