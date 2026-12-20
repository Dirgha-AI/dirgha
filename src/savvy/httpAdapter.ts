/**
 * HTTP adapter: drives the Savvy engine's local task API.
 *
 * Contract source: Dirgha-AI/savvy `docs/task-api.md` and `task_http.py`
 * (PR #21). Every route is pinned in `SAVVY_HTTP_ROUTE_TABLE` and checked
 * against the documented fixture in `__tests__/contract.test.ts`.
 *
 * Security invariants:
 * - Base URL must be loopback (localhost, 127.0.0.1 or ::1) unless the caller
 *   explicitly opts in with `allowNonLocalEndpoints: true`. Credentials in the
 *   URL are always refused.
 * - The bearer token comes from either an explicit `token` or a regular,
 *   non-symlink, 0600 `tokenFile`. A token file is re-read on every request so
 *   rotation/removal fails closed; its contents are never logged or included
 *   in error reasons.
 * - Unknown response fields are tolerated; request bodies only contain fields
 *   documented by the engine.
 *
 * Engine routes spoken (also available under `/v1/task/...`):
 *   POST /task/start          GET|POST /task/status
 *   POST /task/pause          POST /task/resume
 *   POST /task/stop           POST /task/inject
 *   POST /task/respond        POST /task/request-input
 *   GET|POST /task/events     GET /task/events/stream (SSE)
 *   GET|POST /task/screenshots
 *   POST /task/action         POST /task/approval
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import {
  SAVVY_ERROR_CODES,
  SavvyBridgeError,
  assertIdentifier,
  assertText,
  parseActionOutcome,
  parseApprovalTicket,
  parseInputRequest,
  parseTaskEvent,
  parseTaskScreenshot,
  parseTaskSnapshot,
  type ActionInput,
  type ActionOutcome,
  type ApprovalTicket,
  type InputRequest,
  type SavvyCapabilities,
  type SavvyErrorCode,
  type SavvyHealth,
  type SavvyTarget,
  type SavvyTaskClient,
  type TaskEvent,
  type TaskScreenshot,
  type TaskSnapshot,
} from "./contract.js";
import { redactTaskEvent, redactTaskEvents, redactText } from "./redact.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:8765";
const DEFAULT_TIMEOUT_MS = 120_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_TOKEN_BYTES = 4096;

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  body?: ReadableStreamLike | null;
}

export interface ReadableStreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  releaseLock?(): void;
  cancel?(): Promise<void>;
}

export interface ReadableStreamLike {
  getReader(): ReadableStreamReaderLike;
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
  /** Inline bearer token (tests/embedding). Prefer `tokenFile` in production. */
  token?: string;
  /** Path to a 0600 bearer token file, re-read on each request. */
  tokenFile?: string;
  allowNonLocalEndpoints?: boolean;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  /** Report screenshot capture capability (engine default is unsupported). */
  screenshotsSupported?: boolean;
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

/**
 * Route table pinned against the engine's documented table (`docs/task-api.md`).
 * The contract test reads a copied fixture of that table and fails on drift.
 */
export const SAVVY_HTTP_ROUTES = {
  start: { method: "POST", path: "/task/start" },
  statusGet: { method: "GET", path: "/task/status" },
  statusPost: { method: "POST", path: "/task/status" },
  pause: { method: "POST", path: "/task/pause" },
  resume: { method: "POST", path: "/task/resume" },
  stop: { method: "POST", path: "/task/stop" },
  inject: { method: "POST", path: "/task/inject" },
  respond: { method: "POST", path: "/task/respond" },
  requestInput: { method: "POST", path: "/task/request-input" },
  eventsGet: { method: "GET", path: "/task/events" },
  eventsPost: { method: "POST", path: "/task/events" },
  eventsStream: { method: "GET", path: "/task/events/stream" },
  screenshotsGet: { method: "GET", path: "/task/screenshots" },
  screenshotsPost: { method: "POST", path: "/task/screenshots" },
  action: { method: "POST", path: "/task/action" },
  approval: { method: "POST", path: "/task/approval" },
} as const;

export type SavvyHttpRouteName = keyof typeof SAVVY_HTTP_ROUTES;
export type SavvyHttpMethod = "GET" | "POST";

export const SAVVY_HTTP_ROUTE_TABLE: ReadonlyArray<{
  name: SavvyHttpRouteName;
  method: SavvyHttpMethod;
  path: string;
}> = (Object.keys(SAVVY_HTTP_ROUTES) as SavvyHttpRouteName[]).map((name) => ({
  name,
  ...SAVVY_HTTP_ROUTES[name],
}));

const MAX_TOKEN_ERROR = "token file is invalid";

/**
 * Read a bearer token from a regular, non-symlink, 0600 file. Fails closed on
 * any permission, type, size or content problem; never includes file contents
 * in an error.
 */
export function loadSavvyTokenFile(path: string): string {
  let fd: number;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(path, flags);
  } catch {
    throw new SavvyBridgeError(
      "invalid_token_file",
      `token file unavailable: ${path}`,
    );
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new SavvyBridgeError(
        "invalid_token_file",
        "token file must be a regular file",
      );
    }
    if (process.platform !== "win32") {
      const mode = info.mode & 0o777;
      if ((mode & 0o077) !== 0) {
        throw new SavvyBridgeError(
          "invalid_token_file",
          `token file permissions must be 0600 (got ${mode.toString(8).padStart(4, "0")})`,
        );
      }
      if ((mode & 0o400) === 0) {
        throw new SavvyBridgeError(
          "invalid_token_file",
          "token file is not readable by its owner",
        );
      }
    }
    if (info.size <= 0 || info.size > MAX_TOKEN_BYTES) {
      throw new SavvyBridgeError("invalid_token_file", MAX_TOKEN_ERROR);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.alloc(1024);
    for (;;) {
      const read = readSync(fd, scratch, 0, scratch.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_TOKEN_BYTES) {
        throw new SavvyBridgeError("invalid_token_file", MAX_TOKEN_ERROR);
      }
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    const raw = Buffer.concat(chunks);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new SavvyBridgeError("invalid_token_file", "token file must be UTF-8");
    }
    const token = text.trim();
    if (!token) {
      throw new SavvyBridgeError("invalid_token_file", "token file is empty");
    }
    if (/\s/.test(token)) {
      throw new SavvyBridgeError(
        "invalid_token_file",
        "token must not contain whitespace",
      );
    }
    return token;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close failures
    }
  }
}

const BRIDGE_LOCAL_ERROR_CODES: ReadonlySet<string> = new Set([
  "engine_unavailable",
  "invalid_endpoint",
  "invalid_response",
  "command_failed",
  "timeout",
  "http_error",
  "conflict",
  "unsupported",
]);

/**
 * Codes the engine documents/emits that the adapter will surface verbatim.
 * Bridge-local codes (`engine_unavailable`, `timeout`, …) are never accepted
 * from the wire: a reply cannot claim to be a transport failure.
 */
const WIRE_ERROR_CODES: ReadonlySet<string> = new Set(
  SAVVY_ERROR_CODES.filter((code) => !BRIDGE_LOCAL_ERROR_CODES.has(code)),
);

function excerpt(text: string, limit = 300): string {
  const cleaned = redactText(text).trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubToken(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
}

function mapHttpError(
  status: number,
  payloadText: string,
  method: string,
  path: string,
  token?: string,
): SavvyBridgeError {
  let payload: Record<string, unknown> = {};
  if (payloadText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(payloadText);
      if (isRecord(parsed)) payload = parsed;
    } catch {
      payload = {};
    }
  }
  const engineCode =
    typeof payload.code === "string" && payload.code.length > 0
      ? payload.code
      : null;
  let code: SavvyErrorCode;
  if (engineCode && WIRE_ERROR_CODES.has(engineCode)) {
    code = engineCode as SavvyErrorCode;
  } else if (status === 401) {
    code = "unauthorized";
  } else if (status === 404) {
    code = "not_found";
  } else if (status === 409) {
    code = "conflict";
  } else {
    code = "http_error";
  }
  const message =
    typeof payload.error === "string" && payload.error.length > 0
      ? payload.error
      : payloadText;
  const detail = scrubToken(excerpt(message), token);
  return new SavvyBridgeError(
    code,
    `Savvy API ${method} ${path} returned ${status}${detail ? `: ${detail}` : ""}`,
    { status, engineCode: engineCode ?? undefined },
  );
}

// -- SSE framing ------------------------------------------------------------

export interface SseFrame {
  id: string | null;
  event: string | null;
  data: string;
  retry: number | null;
}

/**
 * Incremental text/event-stream parser. Handles CRLF/LF/CR line endings,
 * comment/keepalive lines, multi-line `data:` fields and fields split across
 * chunk boundaries. Blank lines dispatch a frame; comment-only frames do not.
 */
export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private event: string | null = null;
  private id: string | null = null;
  private retry: number | null = null;

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let lineStart = 0;
    let index = 0;
    while (index < this.buffer.length) {
      const char = this.buffer[index];
      if (char !== "\n" && char !== "\r") {
        index += 1;
        continue;
      }
      if (char === "\r" && index === this.buffer.length - 1) {
        // Could be the first half of a CRLF split across chunks.
        break;
      }
      const line = this.buffer.slice(lineStart, index);
      if (char === "\r" && this.buffer[index + 1] === "\n") index += 1;
      this.processLine(line, frames);
      index += 1;
      lineStart = index;
    }
    this.buffer = this.buffer.slice(lineStart);
    return frames;
  }

  end(): SseFrame[] {
    const frames: SseFrame[] = [];
    if (this.buffer.length > 0) {
      this.processLine(this.buffer.replace(/\r$/, ""), frames);
      this.buffer = "";
    }
    this.dispatch(frames);
    return frames;
  }

  private processLine(line: string, frames: SseFrame[]): void {
    if (line === "") {
      this.dispatch(frames);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "event") {
      this.event = value;
    } else if (field === "id") {
      if (!value.includes("\0")) this.id = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) this.retry = Number(value);
    }
  }

  private dispatch(frames: SseFrame[]): void {
    if (this.dataLines.length > 0) {
      frames.push({
        id: this.id,
        event: this.event,
        data: this.dataLines.join("\n"),
        retry: this.retry,
      });
    }
    this.dataLines = [];
    this.event = null;
    this.retry = null;
  }
}

export function parseSseText(text: string): SseFrame[] {
  const parser = new SseParser();
  return [...parser.push(text), ...parser.end()];
}

function taskEventFromSseFrame(
  frame: SseFrame,
  taskId: string,
): TaskEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    throw new SavvyBridgeError(
      "invalid_response",
      "SSE event data was not valid JSON",
    );
  }
  const event = parseTaskEvent(parsed, { taskId });
  if (isRecord(parsed) && frame.event) {
    const rawKind = typeof parsed.kind === "string" ? parsed.kind : null;
    if (rawKind && rawKind !== frame.event) {
      throw new SavvyBridgeError(
        "invalid_response",
        `SSE event field ${frame.event} does not match payload kind ${rawKind}`,
      );
    }
  }
  return redactTaskEvent(event);
}

function isActionInput(value: unknown): value is ActionInput {
  return isRecord(value);
}

/** Strict action payload validation: engine rejects unknown fields. */
export function validateActionInput(action: unknown): ActionInput {
  if (!isActionInput(action)) {
    throw new SavvyBridgeError("invalid_action", "action must be a JSON object");
  }
  const allowed = new Set(["kind", "text", "target"]);
  const unknown = Object.keys(action).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new SavvyBridgeError(
      "invalid_action",
      `action has unknown fields: ${unknown.sort().join(", ")}`,
    );
  }
  const kind = action.kind;
  if (typeof kind !== "string" || kind.trim().length === 0) {
    throw new SavvyBridgeError(
      "invalid_action",
      "action kind must be a non-empty string",
    );
  }
  if (action.text !== undefined && typeof action.text !== "string") {
    throw new SavvyBridgeError("invalid_action", "action text must be a string");
  }
  if (action.target !== undefined && typeof action.target !== "string") {
    throw new SavvyBridgeError("invalid_action", "action target must be a string");
  }
  const out: ActionInput = { kind: kind.trim() };
  if (action.text !== undefined) out.text = action.text;
  if (action.target !== undefined) out.target = action.target;
  return out;
}

export interface RespondInputLike {
  taskId: string;
  requestId?: string;
  message: string;
}

export class SavvyHttpAdapter implements SavvyTaskClient {
  private readonly endpoint: ResolvedEndpoint;
  private readonly token: string | undefined;
  private readonly tokenFile: string | undefined;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly screenshotsSupported: boolean;

  constructor(options: HttpAdapterOptions = {}) {
    this.endpoint = resolveSavvyEndpoint(options.baseUrl ?? DEFAULT_BASE_URL, {
      allowNonLocalEndpoints: options.allowNonLocalEndpoints,
    });
    if (options.token !== undefined && options.tokenFile !== undefined) {
      throw new SavvyBridgeError(
        "invalid_request",
        "pass either token or tokenFile, not both",
      );
    }
    if (options.token !== undefined && /[\r\n]/.test(options.token)) {
      throw new SavvyBridgeError(
        "invalid_token_file",
        "token must not contain control characters",
      );
    }
    this.token = options.token;
    this.tokenFile = options.tokenFile;
    if (this.tokenFile !== undefined) {
      // Fail closed at construction if the token file is missing/unsafe.
      loadSavvyTokenFile(this.tokenFile);
    }
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.screenshotsSupported = options.screenshotsSupported === true;
    if (typeof this.fetchFn !== "function") {
      throw new SavvyBridgeError("engine_unavailable", "no fetch implementation available");
    }
  }

  get baseUrl(): string {
    return this.endpoint.baseUrl;
  }

  private authToken(): string | undefined {
    if (this.tokenFile !== undefined) return loadSavvyTokenFile(this.tokenFile);
    return this.token;
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
    let url = `${this.endpoint.baseUrl}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        params.set(key, String(value));
      }
      const encoded = params.toString();
      if (encoded) url += `?${encoded}`;
    }
    return url;
  }

  private async requestJson(
    method: SavvyHttpMethod,
    path: string,
    options: {
      body?: Record<string, unknown>;
      query?: Record<string, string | number | undefined>;
      stream?: boolean;
    } = {},
  ): Promise<unknown> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const token = this.authToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: FetchResponseLike;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal,
      });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (controller.signal.aborted) {
        throw new SavvyBridgeError("timeout", `Savvy engine at ${this.endpoint.origin} timed out`);
      }
      throw new SavvyBridgeError(
        "engine_unavailable",
        `Savvy engine unreachable at ${this.endpoint.origin}: ${scrubToken(excerpt(reason, 160), token)}`,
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
      throw mapHttpError(response.status, text, method, path, token);
    }
    if (text.trim().length === 0) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new SavvyBridgeError(
        "invalid_response",
        `Savvy API ${method} ${path} returned invalid JSON: ${excerpt(text, 160)}`,
      );
    }
  }

  private async probeReachable(): Promise<void> {
    try {
      await this.requestJson(SAVVY_HTTP_ROUTES.statusGet.method, SAVVY_HTTP_ROUTES.statusGet.path);
    } catch (cause) {
      // A task_not_found reply means the authenticated task API is up; there
      // are simply no tasks yet.
      if (
        cause instanceof SavvyBridgeError &&
        (cause.code === "task_not_found" || cause.code === "not_found")
      ) {
        return;
      }
      throw cause;
    }
  }

  async health(): Promise<SavvyHealth> {
    try {
      const json = await this.requestJson(
        SAVVY_HTTP_ROUTES.statusGet.method,
        SAVVY_HTTP_ROUTES.statusGet.path,
      );
      if (json !== null) parseTaskSnapshot(json);
      return { available: true, reason: null, engine: "savvy", version: null };
    } catch (cause) {
      if (
        cause instanceof SavvyBridgeError &&
        (cause.code === "task_not_found" || cause.code === "not_found")
      ) {
        return { available: true, reason: null, engine: "savvy", version: null };
      }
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

  async capabilities(): Promise<SavvyCapabilities> {
    // The task API has no /capabilities endpoint; probe the authenticated
    // status route (task_not_found still proves the API is reachable).
    await this.probeReachable();
    const surfaces: readonly SavvyTarget[] = ["desktop", "browser", "terminal", "phone"];
    return {
      engine: "savvy",
      version: null,
      dryRunDefault: true,
      taskControl: true,
      approvals: true,
      screenshots: this.screenshotsSupported,
      surfaces,
    };
  }

  async startTask(input: { intent: string; target?: string; taskId?: string }): Promise<TaskSnapshot> {
    if (input.target !== undefined) assertIdentifier(input.target, "target");
    const body: Record<string, unknown> = { goal: assertText(input.intent, "intent") };
    if (input.taskId !== undefined) {
      body.task_id = assertIdentifier(input.taskId, "taskId");
    }
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.start.method,
      SAVVY_HTTP_ROUTES.start.path,
      { body },
    );
    return parseTaskSnapshot(json);
  }

  async pause(taskId: string): Promise<TaskSnapshot> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.pause.method,
      SAVVY_HTTP_ROUTES.pause.path,
      { body: { task_id: assertIdentifier(taskId, "taskId") } },
    );
    return parseTaskSnapshot(json);
  }

  async resume(taskId: string): Promise<TaskSnapshot> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.resume.method,
      SAVVY_HTTP_ROUTES.resume.path,
      { body: { task_id: assertIdentifier(taskId, "taskId") } },
    );
    return parseTaskSnapshot(json);
  }

  async stop(taskId: string): Promise<TaskSnapshot> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.stop.method,
      SAVVY_HTTP_ROUTES.stop.path,
      { body: { task_id: assertIdentifier(taskId, "taskId") } },
    );
    return parseTaskSnapshot(json);
  }

  async status(taskId: string): Promise<TaskSnapshot> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.statusGet.method,
      SAVVY_HTTP_ROUTES.statusGet.path,
      { query: { task_id: assertIdentifier(taskId, "taskId") } },
    );
    return parseTaskSnapshot(json);
  }

  async inject(input: { taskId: string; text: string }): Promise<TaskSnapshot> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.inject.method,
      SAVVY_HTTP_ROUTES.inject.path,
      {
        body: {
          task_id: assertIdentifier(input.taskId, "taskId"),
          message: assertText(input.text, "text"),
        },
      },
    );
    return parseTaskSnapshot(json);
  }

  /**
   * Surface approval decision. The engine task API's `/task/respond` verb
   * answers a pending input/approval request with a message; the surface's
   * approve/deny decision is passed as that message bound to the request id.
   */
  async respond(input: { taskId: string; approvalId: string; decision: string }): Promise<TaskSnapshot> {
    if (input.decision !== "approve" && input.decision !== "deny") {
      throw new SavvyBridgeError(
        "unsupported",
        `respond decision must be approve or deny, got ${input.decision}`,
      );
    }
    return this.respondInput({
      taskId: assertIdentifier(input.taskId, "taskId"),
      requestId: assertIdentifier(input.approvalId, "approvalId"),
      message: input.decision,
    });
  }

  /** Engine-native input-request reply (`POST /task/respond`). */
  async respondInput(input: RespondInputLike): Promise<TaskSnapshot> {
    const body: Record<string, unknown> = {
      message: assertText(input.message, "message"),
    };
    if (input.taskId !== undefined) {
      body.task_id = assertIdentifier(input.taskId, "taskId");
    }
    if (input.requestId !== undefined) {
      body.request_id = assertIdentifier(input.requestId, "requestId");
    }
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.respond.method,
      SAVVY_HTTP_ROUTES.respond.path,
      { body },
    );
    return parseTaskSnapshot(json);
  }

  async requestInput(input: { taskId?: string; prompt: string }): Promise<InputRequest> {
    const body: Record<string, unknown> = { prompt: assertText(input.prompt, "prompt") };
    if (input.taskId !== undefined) {
      body.task_id = assertIdentifier(input.taskId, "taskId");
    }
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.requestInput.method,
      SAVVY_HTTP_ROUTES.requestInput.path,
      { body },
    );
    return parseInputRequest(json);
  }

  async events(
    taskId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<TaskEvent[]> {
    const after =
      typeof options.after === "number" && Number.isFinite(options.after)
        ? Math.trunc(options.after)
        : undefined;
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.trunc(options.limit)
        : undefined;
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.eventsGet.method,
      SAVVY_HTTP_ROUTES.eventsGet.path,
      {
        query: {
          task_id: assertIdentifier(taskId, "taskId"),
          after,
          limit,
        },
      },
    );
    if (!isRecord(json) || !Array.isArray(json.events)) {
      throw new SavvyBridgeError("invalid_response", "events reply has no events array");
    }
    const resolvedTaskId =
      typeof json.task_id === "string" && json.task_id.length > 0
        ? json.task_id
        : taskId;
    return redactTaskEvents(
      json.events.map((item) => parseTaskEvent(item, { taskId: resolvedTaskId })),
    );
  }

  /**
   * SSE event stream (`GET /task/events/stream`). Yields redacted events in
   * ascending seq order; comment keepalives are ignored. Frames are parsed
   * incrementally from a ReadableStream body or from a finite text fallback.
   */
  async *streamEvents(
    taskId: string,
    options: {
      after?: number;
      lastEventId?: string;
      signal?: AbortSignal;
    } = {},
  ): AsyncGenerator<TaskEvent> {
    const id = assertIdentifier(taskId, "taskId");
    const after =
      typeof options.after === "number" && Number.isFinite(options.after)
        ? Math.trunc(options.after)
        : undefined;
    const url = this.buildUrl(SAVVY_HTTP_ROUTES.eventsStream.path, {
      task_id: id,
      after,
    });
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    const token = this.authToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (options.lastEventId !== undefined) {
      headers["Last-Event-ID"] = options.lastEventId;
    }
    let response: FetchResponseLike;
    try {
      response = await this.fetchFn(url, {
        method: SAVVY_HTTP_ROUTES.eventsStream.method,
        headers,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (options.signal?.aborted) {
        throw new SavvyBridgeError("timeout", "Savvy engine event stream timed out");
      }
      throw new SavvyBridgeError(
        "engine_unavailable",
        `Savvy engine unreachable at ${this.endpoint.origin}: ${scrubToken(excerpt(reason, 160), token)}`,
      );
    }
    if (!response.ok) {
      let text = "";
      try {
        text = await response.text();
      } catch {
        text = "";
      }
      throw mapHttpError(
        response.status,
        text,
        SAVVY_HTTP_ROUTES.eventsStream.method,
        SAVVY_HTTP_ROUTES.eventsStream.path,
        token,
      );
    }
    const parser = new SseParser();
    const body = response.body;
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunk = decoder.decode(value, { stream: true });
          for (const frame of parser.push(chunk)) {
            yield taskEventFromSseFrame(frame, id);
          }
        }
        const tail = decoder.decode();
        if (tail.length > 0) {
          for (const frame of parser.push(tail)) {
            yield taskEventFromSseFrame(frame, id);
          }
        }
        for (const frame of parser.end()) {
          yield taskEventFromSseFrame(frame, id);
        }
      } finally {
        reader.releaseLock?.();
      }
      return;
    }
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    for (const frame of parseSseText(text)) {
      yield taskEventFromSseFrame(frame, id);
    }
  }

  async screenshots(taskId: string): Promise<TaskScreenshot[]> {
    const id = assertIdentifier(taskId, "taskId");
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.screenshotsGet.method,
      SAVVY_HTTP_ROUTES.screenshotsGet.path,
      { query: { task_id: id } },
    );
    if (!isRecord(json) || !Array.isArray(json.screenshots)) {
      throw new SavvyBridgeError(
        "invalid_response",
        "screenshots reply has no screenshots array",
      );
    }
    const resolvedTaskId =
      typeof json.task_id === "string" && json.task_id.length > 0
        ? json.task_id
        : id;
    return json.screenshots.map((item) =>
      parseTaskScreenshot(item, { taskId: resolvedTaskId }),
    );
  }

  async captureScreenshot(input: {
    taskId?: string;
    name?: string;
  } = {}): Promise<TaskScreenshot> {
    const body: Record<string, unknown> = {
      name: assertIdentifier(input.name ?? "screenshot", "name"),
    };
    let taskId =
      input.taskId !== undefined ? assertIdentifier(input.taskId, "taskId") : undefined;
    if (taskId === undefined) {
      // `POST /task/screenshots` with no task_id captures the latest task, but
      // the artifact record it returns carries no task_id. Resolve it first so
      // the returned screenshot is attributed to a real task.
      taskId = await this.latestTaskId();
    }
    body.task_id = taskId;
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.screenshotsPost.method,
      SAVVY_HTTP_ROUTES.screenshotsPost.path,
      { body },
    );
    const resolvedTaskId =
      isRecord(json) && typeof json.task_id === "string" && json.task_id.length > 0
        ? json.task_id
        : taskId;
    return parseTaskScreenshot(json, { taskId: resolvedTaskId });
  }

  /** Resolve the engine's latest task (`GET /task/status` with no id). */
  private async latestTaskId(): Promise<string> {
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.statusGet.method,
      SAVVY_HTTP_ROUTES.statusGet.path,
    );
    return parseTaskSnapshot(json).taskId;
  }

  async submitAction(input: {
    taskId?: string;
    action: ActionInput;
    approvalId?: string;
  }): Promise<ActionOutcome> {
    const action = validateActionInput(input.action);
    const body: Record<string, unknown> = { action };
    if (input.taskId !== undefined) {
      body.task_id = assertIdentifier(input.taskId, "taskId");
    }
    if (input.approvalId !== undefined) {
      body.approval_id = assertIdentifier(input.approvalId, "approvalId");
    }
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.action.method,
      SAVVY_HTTP_ROUTES.action.path,
      { body },
    );
    return parseActionOutcome(json);
  }

  async issueApproval(input: {
    taskId?: string;
    action: ActionInput;
    source?: string;
  }): Promise<ApprovalTicket> {
    const action = validateActionInput(input.action);
    const source = input.source ?? "human";
    if (typeof source !== "string" || source.trim().length === 0) {
      throw new SavvyBridgeError("invalid_request", "source must be a non-empty string");
    }
    const body: Record<string, unknown> = { action, source };
    if (input.taskId !== undefined) {
      body.task_id = assertIdentifier(input.taskId, "taskId");
    }
    const json = await this.requestJson(
      SAVVY_HTTP_ROUTES.approval.method,
      SAVVY_HTTP_ROUTES.approval.path,
      { body },
    );
    return parseApprovalTicket(json);
  }
}
