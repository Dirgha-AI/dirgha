/**
 * Minimal MCP client: JSON-RPC 2.0 over a Transport, with request
 * correlation by id and a simple notification fan-out. Sufficient for
 * initialize / tools/list / tools/call and resources/read.
 */

import { Transport, StdioTransport, HttpTransport } from "./transport.js";
import { McpError } from "./errors.js";
import type { McpServerSpec } from "./loader.js";

export { McpError } from "./errors.js";

/** Maximum JSON-RPC result pages returned by each discovery operation. */
export const MCP_DISCOVERY_PAGE_LIMIT = 100;
/** Hard bound on one discovery response and on the CLI's JSON envelope. */
export const MCP_DISCOVERY_MAX_BYTES = 64 * 1024;

/** Filesystem roots the host explicitly permits the client to expose. */
export interface McpRoot {
  uri: string;
  name?: string;
}

export interface McpClient {
  initialize(): Promise<InitializeResult>;
  /** Subscribe to server-initiated notifications (CLI-36). Returns an unsubscribe fn. */
  onNotification?(handler: (event: { method: string; params?: unknown }) => void): () => void;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, arguments_: unknown): Promise<McpToolCallResult>;
  listResources(): Promise<McpResource[]>;
  readResource(uri: string): Promise<McpResourceContents[]>;
  listResourceTemplates(): Promise<McpResourceTemplate[]>;
  listPrompts(): Promise<McpPrompt[]>;
  getPrompt(name: string, args?: Record<string, string>): Promise<McpPromptResult>;
  getCapabilities?(): Record<string, unknown> | undefined;
  /** The host's explicit discovery capabilities. Elicitation is never offered. */
  getClientCapabilities?(): { roots: unknown[]; capabilities: { roots: { listChanged: false }; elicitation: false } };
  close(): Promise<void>;
}

export interface InitializeResult {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
  /** Optional usage instructions the server wants shown to the model. */
  instructions?: string;
}

/** A prompt template advertised by an MCP server (prompts/list). */
export interface McpPrompt {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptContent {
  type: "text" | "image" | "audio" | "resource";
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: McpResourceContents;
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: McpPromptContent;
}

export interface McpPromptResult {
  description?: string;
  messages: McpPromptMessage[];
}

/** The protocol version this client probes for first. */
export const PROBE_PROTOCOL_VERSION = "2026-07-28";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

/** A resource advertised by an MCP server (resources/list). */
export interface McpResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

/** One entry of a resources/read reply. */
export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/** Default per-request JSON-RPC timeout: 30 s. */
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;

export interface McpTimeouts {
  startupMs: number;
  catalogMs: number;
  executionMs: number;
}

/** Defaults: 30 s startup, 30 s catalog, 12 h execution. */
export const DEFAULT_MCP_TIMEOUTS: McpTimeouts = {
  startupMs: 30_000,
  catalogMs: 30_000,
  executionMs: 12 * 60 * 60 * 1000,
};

/** The phase a JSON-RPC request belongs to, for timeout selection. */
export type McpRequestKind = "startup" | "catalog" | "execution";

export function requestKindForMethod(method: string): McpRequestKind {
  if (method === "initialize") return "startup";
  if (method.endsWith("/list")) return "catalog";
  return "execution";
}

/**
 * Resolve the three-phase timeouts for one server entry. A legacy single
 * `timeoutMs` applies to every phase; `timeout.{startup,catalog,execution}`
 * overrides any phase individually.
 */
export function resolveMcpTimeouts(entry?: {
  timeoutMs?: number;
  timeout?: Partial<McpTimeouts>;
}): McpTimeouts {
  const base: McpTimeouts =
    entry?.timeoutMs !== undefined && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
      ? { startupMs: entry.timeoutMs, catalogMs: entry.timeoutMs, executionMs: entry.timeoutMs }
      : { ...DEFAULT_MCP_TIMEOUTS };
  const override = entry?.timeout;
  if (override) {
    for (const key of ["startupMs", "catalogMs", "executionMs"] as const) {
      const value = override[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) base[key] = value;
    }
  }
  return base;
}

/** An elicitation request from the server to the user (elicitation/create). */
export interface McpElicitationRequest {
  message?: string;
  requestedSchema?: Record<string, unknown>;
}

export interface McpElicitationResponse {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/**
 * Resolve the per-request timeout for one MCP server entry.
 *
 * Computer-use servers (e.g. Savvy) should set `timeoutMs: 120000`: a
 * realistic screen-grab + plan + actuate + verify turn exceeds 30 s, and on
 * timeout the client rejects while the server may still complete the action.
 * Every other server keeps the 30 s default so a crashed server cannot hang
 * the parent forever.
 */
export function resolveRequestTimeoutMs(server?: {
  timeoutMs?: number;
}): number {
  return server?.timeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Create a governed MCP transport/client with no implicit filesystem roots. */
export function createMcpClient(
  spec: McpServerSpec,
  opts: {
    discovery?: boolean;
    maxResponseBytes?: number;
    /** Inspection overrides; persistent agent loading does not use these options. */
    requestTimeoutMs?: number;
    initializationTimeoutMs?: number;
  } = {},
): DefaultMcpClient {
  const requestTimeoutMs = opts.requestTimeoutMs ?? spec.timeoutMs;
  const transport = "url" in spec
    ? new HttpTransport({
      url: spec.url,
      ...(spec.bearerToken !== undefined ? { bearerToken: spec.bearerToken } : {}),
      ...(spec.bearerProvider !== undefined ? { bearerProvider: spec.bearerProvider } : {}),
      ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
      ...(requestTimeoutMs !== undefined ? { timeoutMs: requestTimeoutMs } : {}),
      ...(opts.maxResponseBytes !== undefined || opts.discovery ? { maxResponseBytes: opts.maxResponseBytes ?? MCP_DISCOVERY_MAX_BYTES } : {}),
    })
    : new StdioTransport({
      command: spec.command,
      // StdioTransport itself merges these additions with safeEnvironment().
      ...(spec.args !== undefined ? { args: spec.args } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      ...(opts.discovery ? { maxMessageBytes: MCP_DISCOVERY_MAX_BYTES, respawn: false } : {}),
    });
  return new DefaultMcpClient(transport, {
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(opts.initializationTimeoutMs !== undefined
      ? { initializationTimeoutMs: opts.initializationTimeoutMs }
      : opts.discovery ? { initializationTimeoutMs: 5_000 } : {}),
    ...(opts.discovery || opts.maxResponseBytes !== undefined
      ? { maxResponseBytes: opts.maxResponseBytes ?? MCP_DISCOVERY_MAX_BYTES } : {}),
    discovery: opts.discovery === true,
    roots: [], // Discovery must expose only what the trusted host supplied.
  });
}

export class DefaultMcpClient implements McpClient {
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (err: unknown) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private requestTimeoutMs?: number;
  private timeouts: McpTimeouts;
  private notificationHandlers: Array<
    (event: { method: string; params?: unknown }) => void
  > = [];
  /** Protocol version the server answered initialize with. */
  negotiatedProtocolVersion?: string;
  /** Server instructions from initialize, when the server sends them. */
  serverInstructions?: string;
  private elicitationHandler?: (
    request: McpElicitationRequest,
  ) => Promise<McpElicitationResponse> | McpElicitationResponse;
  private readonly roots: McpRoot[];
  private readonly clientInfo: { name: string; version: string };
  private readonly maxResponseBytes?: number;
  private readonly discovery: boolean;
  private readonly initializationTimeoutMs: number | undefined;
  private capabilities?: Record<string, unknown>;

  constructor(
    private transport: Transport,
    opts: {
      requestTimeoutMs?: number;
      timeouts?: Partial<McpTimeouts>;
      onElicit?: (
        request: McpElicitationRequest,
      ) => Promise<McpElicitationResponse> | McpElicitationResponse;
      /** Optional fail-closed byte bound for untrusted discovery replies. */
      maxResponseBytes?: number;
      /** Read-only inspection must honor the server's advertised methods. */
      discovery?: boolean;
      /** Bound child startup separately from the shorter per-operation deadline. */
      initializationTimeoutMs?: number;
      roots?: McpRoot[];
      clientInfo?: { name: string; version: string };
    } = {},
  ) {
    // 30 s default — enough for slow MCP tools, short enough that a
    // server crash during a request can't hang the parent forever.
    // Computer-use servers override this via their server entry's timeoutMs.
    this.timeouts = resolveMcpTimeouts(
      opts.timeouts ? { timeout: opts.timeouts } : undefined,
    );
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.elicitationHandler = opts.onElicit;
    this.roots = (opts.roots ?? []).map((root) => ({ ...root }));
    this.clientInfo = opts.clientInfo ?? { name: "dirgha-cli", version: "0.2.0" };
    this.maxResponseBytes = opts.maxResponseBytes;
    this.discovery = opts.discovery === true;
    this.initializationTimeoutMs = opts.initializationTimeoutMs;
    this.transport.onMessage((msg) => this.handle(msg));
    this.transport.onClose?.((reason) => this.failPending(reason ?? "transport closed"));
  }

  /** Per-phase timeout in ms for a request method. */
  timeoutFor(method: string): number {
    if (this.requestTimeoutMs !== undefined) return this.requestTimeoutMs;
    const kind = requestKindForMethod(method);
    return kind === "startup"
      ? this.timeouts.startupMs
      : kind === "catalog"
        ? this.timeouts.catalogMs
        : this.timeouts.executionMs;
  }

  /**
   * Subscribe to server-initiated notifications. Any message that is a
   * well-formed JSON-RPC notification (jsonrpc 2.0, string method, no id) is
   * fanned out here in arrival order. Returns an unsubscribe function.
   */
  onNotification(
    handler: (event: { method: string; params?: unknown }) => void,
  ): () => void {
    this.notificationHandlers.push(handler);
    return () => {
      this.notificationHandlers = this.notificationHandlers.filter(
        (h) => h !== handler,
      );
    };
  }

  getCapabilities(): Record<string, unknown> | undefined {
    return this.capabilities === undefined ? undefined : structuredClone(this.capabilities);
  }

  getClientCapabilities(): { roots: unknown[]; capabilities: { roots: { listChanged: false }; elicitation: false } } {
    return {
      roots: this.roots.map((root) => ({ ...root })),
      capabilities: { roots: { listChanged: false }, elicitation: false },
    };
  }

  private failPending(reason: string | Error): void {
    for (const [, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(typeof reason === "string" ? new Error(reason) : reason);
    }
    this.pending.clear();
  }

  async initialize(): Promise<InitializeResult> {
    // The *reply* alone is not the handshake. A notification write waiting on
    // backpressure remains under this same startup deadline, even after the
    // correlated initialize request has left the pending-request map.
    const timeoutMs = this.initializationTimeoutMs;
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const remaining = () => Math.max(1, (deadline ?? Date.now()) - Date.now());
    let timer: NodeJS.Timeout | undefined;
    let expiry: Promise<never> | undefined;
    if (timeoutMs !== undefined) {
      expiry = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new McpError(
            `MCP initialization timed out after ${timeoutMs}ms (including the initialized notification)`,
            "timeout",
          );
          reject(error);
          void this.transport.close(error).catch(() => { /* the initialization rejection is authoritative */ });
        }, timeoutMs);
        timer.unref();
      });
    }
    const bounded = <T>(operation: Promise<T>): Promise<T> => expiry
      ? Promise.race([operation, expiry])
      : operation;
    try {
      // Carry the configured startup deadline, not a recomputed remainder:
      // the expiry timer is the authority, and a 1 ms-shortened remainder let
      // the request timer win the race with a different timeout in its message.
      const result = await bounded(this.request<InitializeResult>("initialize", {
        protocolVersion: PROBE_PROTOCOL_VERSION,
        capabilities: { tools: {}, elicitation: {}, roots: { listChanged: false } },
        clientInfo: this.clientInfo,
      }, timeoutMs));
      if (this.discovery) {
        const init = result as unknown;
        if (!isRecord(init) || typeof init.protocolVersion !== "string"
          || !isRecord(init.capabilities) || !isRecord(init.serverInfo)
          || typeof init.serverInfo.name !== "string" || typeof init.serverInfo.version !== "string") {
          throw new McpError("MCP initialize returned an invalid result shape", "protocol-error");
        }
      }
      // MCP ordering is part of the protocol, not optional CLI bookkeeping.
      // Await the write so later requests cannot overtake this notification.
      await bounded(this.transport.send({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }, timeoutMs === undefined ? undefined : remaining()));
      this.capabilities = result?.capabilities;
      this.negotiatedProtocolVersion = result?.protocolVersion;
      if (typeof result?.instructions === "string" && result.instructions.trim().length > 0) {
        this.serverInstructions = result.instructions.trim();
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async listTools(): Promise<McpTool[]> {
    this.requireDiscoveryCapability("tools");
    return this.list<McpTool, "tools">("tools/list", "tools");
  }

  async callTool(
    name: string,
    arguments_: unknown,
  ): Promise<McpToolCallResult> {
    return await this.request<McpToolCallResult>("tools/call", {
      name,
      arguments: arguments_,
    });
  }

  async listResources(): Promise<McpResource[]> {
    this.requireDiscoveryCapability("resources");
    return this.list<McpResource, "resources">("resources/list", "resources");
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    this.requireDiscoveryCapability("resources");
    return this.list<McpResourceTemplate, "resourceTemplates">(
      "resources/templates/list",
      "resourceTemplates",
    );
  }

  async listPrompts(): Promise<McpPrompt[]> {
    this.requireDiscoveryCapability("prompts");
    return this.list<McpPrompt, "prompts">("prompts/list", "prompts");
  }

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<McpPromptResult> {
    this.requireDiscoveryCapability("prompts");
    const result = await this.request<McpPromptResult>("prompts/get", {
      name,
      arguments: args,
    });
    if (this.discovery) {
      if (!isRecord(result) || !Array.isArray(result.messages)) {
        throw new McpError("MCP prompts/get returned an invalid result shape", "protocol-error");
      }
      if (result.messages.some((message) => !isRecord(message)
        || (message.role !== "user" && message.role !== "assistant")
        || !isPromptContent(message.content))) {
        throw new McpError("MCP prompts/get returned an invalid message entry", "protocol-error");
      }
      return result;
    }
    return { description: result?.description, messages: result?.messages ?? [] };
  }

  private requireDiscoveryCapability(kind: "tools" | "resources" | "prompts"): void {
    if (!this.discovery) return;
    const capability = this.capabilities?.[kind];
    if (typeof capability !== "object" || capability === null || Array.isArray(capability)) {
      throw new McpError(`MCP server does not advertise ${kind} discovery`, "capability-unsupported");
    }
  }

  /** Follow cursors from a real server, but never follow an endless stream. */
  private async list<T, K extends string>(method: string, key: K): Promise<T[]> {
    const items: T[] = [];
    const cursors = new Set<string>();
    let cursor: unknown;
    for (let page = 0; page < MCP_DISCOVERY_PAGE_LIMIT; page += 1) {
      const result = await this.request<
        { [P in K]?: T[] } & { nextCursor?: unknown }
      >(method, cursor === undefined ? undefined : { cursor });
      if (this.discovery && (!isRecord(result) || !Array.isArray(result[key]))) {
        throw new McpError(`MCP ${method} returned an invalid result shape`, "protocol-error");
      }
      if (this.discovery) validateDiscoveryItems(method, key, result[key]!, this.maxResponseBytes!);
      items.push(...(result[key] ?? []));
      if (this.maxResponseBytes !== undefined
        && Buffer.byteLength(JSON.stringify(items), "utf8") > this.maxResponseBytes) {
        throw new McpError(
          `MCP discovery result exceeded its ${this.maxResponseBytes}-byte bound (method=${method})`,
          "discovery-output-limit",
        );
      }
      cursor = result.nextCursor;
      // Preserve legacy clients' tolerant cursor handling, but never turn a
      // malformed discovery cursor into an apparently complete empty listing.
      // The empty string is a valid cursor; undefined is the end marker.
      if (cursor === undefined || (!this.discovery && !cursor)) return items;
      if (typeof cursor !== "string" || cursors.has(cursor)) {
        throw new McpError(`MCP discovery returned a repeated or invalid cursor (method=${method})`, "protocol-error");
      }
      cursors.add(cursor);
    }
    throw new McpError(`MCP discovery exceeded its ${MCP_DISCOVERY_PAGE_LIMIT}-page bound (method=${method})`, "discovery-output-limit");
  }

  async readResource(uri: string): Promise<McpResourceContents[]> {
    this.requireDiscoveryCapability("resources");
    const result = await this.request<{ contents: McpResourceContents[] }>(
      "resources/read",
      { uri },
    );
    if (this.discovery && (!isRecord(result) || !Array.isArray(result.contents))) {
      throw new McpError("MCP resources/read returned an invalid result shape", "protocol-error");
    }
    if (this.discovery) {
      validateDiscoveryItems("resources/read", "contents", result.contents, this.maxResponseBytes!);
    }
    return result.contents ?? [];
  }

  async close(): Promise<void> {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Client closed"));
    }
    this.pending.clear();
    this.capabilities = undefined;
    await this.transport.close();
  }

  /** One bounded JSON-RPC request/response cycle. */
  private async request<T>(method: string, params?: unknown, deadlineMs?: number): Promise<T> {
    const timeoutMs = deadlineMs ?? this.timeoutFor(method);
    const id = this.nextId++;
    const message: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new McpError(
          `MCP request timed out after ${timeoutMs}ms (method=${method})`,
          "timeout",
        );
        // Reject first: stream/child close may observe the port timer.
        reject(error);
        if (this.maxResponseBytes !== undefined) {
          void this.transport.close().catch(() => { /* best effort: the timeout already has the primary error */ });
        }
      }, timeoutMs);
      timer.unref();
      // Register before the async transport can synchronously dispatch a
      // reply. In particular, initialize errors settle this request before
      // the initialized notification writes, preserving handshake ordering.
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      void this.transport.send(message, timeoutMs).catch((err) => {
        const slot = this.pending.get(id);
        if (!slot) return; // Preserve an earlier response, close, or timeout.
        clearTimeout(slot.timer);
        this.pending.delete(id);
        reject(err);
      });
    });
    // The request owns its rejection; transport.send does not leak it.
    void promise.catch(() => {});
    return promise;
  }

  /**
   * Answer a server-initiated request. Only `elicitation/create` is handled;
   * anything else (sampling, roots) is refused with -32601 so the server is
   * never left waiting.
   */
  private async answerServerRequest(req: JsonRpcServerRequest): Promise<void> {
    try {
      if (req.method === "elicitation/create") {
        const response = this.elicitationHandler
          ? await this.elicitationHandler(
              (req.params ?? {}) as McpElicitationRequest,
            )
          : { action: "decline" as const };
        await this.transport.send({
          jsonrpc: "2.0",
          id: req.id,
          result: response,
        } as unknown as JsonRpcRequest);
        return;
      }
      await this.transport.send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not supported: ${req.method}` },
      } as unknown as JsonRpcRequest);
    } catch {
      /* transport closed — nothing to answer into */
    }
  }

  private handle(raw: unknown): void {
    // Roots are supplied by the trusted host, never read from the workspace
    // or filesystem by a server request. The default is an empty list.
    if (isRootsListRequest(raw)) {
      if (raw.id !== undefined) {
        void this.transport.send({
          jsonrpc: "2.0",
          id: raw.id,
          result: { roots: this.roots.map((root) => ({ ...root })) },
        }).catch(() => { /* transport close rejects no roots request */ });
      }
      return;
    }
    if (isServerRequest(raw, "elicitation/create") && !this.discovery) {
      void this.answerServerRequest(raw);
      return;
    }
    if (isUnsupportedServerRequest(raw)) {
      void this.refuseServerRequest(raw);
      return;
    }
    if (isNotification(raw)) {
      const event = { method: raw.method, params: raw.params };
      for (const handler of this.notificationHandlers) {
        try {
          handler(event);
        } catch {
          // A subscriber throwing must not break the transport read loop or
          // starve other subscribers; skip just this handler.
        }
      }
      return;
    }
    if (!isResponse(raw)) return;
    const pending = this.pending.get(raw.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(raw.id);
    if (this.maxResponseBytes !== undefined
      && Buffer.byteLength(JSON.stringify(raw), "utf8") > this.maxResponseBytes) {
      pending.reject(new McpError(
        `MCP discovery response exceeded its ${this.maxResponseBytes}-byte bound`,
        "discovery-output-limit",
      ));
      return;
    }
    if (raw.error)
      pending.reject(new McpError(`${raw.error.code}: ${raw.error.message}`, "transport-error"));
    else pending.resolve(raw.result);
  }

  private refuseServerRequest(request: JsonRpcNotification & { id?: number | string | null }): Promise<void> {
    if (request.id === null || request.id === undefined) return Promise.resolve();
    return this.transport.send({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32601, message: "MCP client supports only its explicitly configured roots/list response" },
    }).catch(() => { /* the pending request also observes transport closure */ });
  }
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyStringFields(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => value[key] === undefined || typeof value[key] === "string");
}

function isResourceContent(value: unknown): value is McpResourceContents {
  if (!isRecord(value) || typeof value.uri !== "string" || value.uri.length === 0) return false;
  if (value.mimeType !== undefined && typeof value.mimeType !== "string") return false;
  const text = value.text !== undefined;
  const blob = value.blob !== undefined;
  if (text === blob) return false;
  return (text && typeof value.text === "string") || (blob && typeof value.blob === "string");
}

function isPromptContent(value: unknown): value is McpPromptContent {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "text") return typeof value.text === "string";
  if (value.type === "image" || value.type === "audio") {
    return typeof value.data === "string" && typeof value.mimeType === "string";
  }
  return value.type === "resource" && isResourceContent(value.resource);
}

/** Never turn a malformed item into a successful, partially typed inventory. */
function validateDiscoveryItems(method: string, key: string, items: unknown[], maxBytes: number): void {
  if (Buffer.byteLength(JSON.stringify(items), "utf8") > maxBytes) {
    throw new McpError(`MCP discovery result exceeded its ${maxBytes}-byte bound (method=${method})`, "discovery-output-limit");
  }
  for (const item of items) {
    const valid = isRecord(item)
      && (key === "tools"
        ? typeof item.name === "string" && isRecord(item.inputSchema)
          && hasOnlyStringFields(item, ["description"])
        : key === "prompts" ? typeof item.name === "string"
          && hasOnlyStringFields(item, ["description"])
          : key === "resourceTemplates" ? typeof item.uriTemplate === "string"
            && hasOnlyStringFields(item, ["name", "description", "mimeType"])
            : key === "contents" ? isResourceContent(item)
              : typeof item.uri === "string"
                && hasOnlyStringFields(item, ["name", "description", "mimeType"]));
    if (!valid) throw new McpError(`MCP ${method} returned an invalid ${key} entry`, "protocol-error");
  }
}

function isRootsListRequest(v: unknown): v is JsonRpcNotification & { id?: number | string | null } {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    (v as { method?: unknown }).method === "roots/list"
  );
}

function isServerRequest(v: unknown, method: string): v is JsonRpcNotification & { id: number | string } {
  return typeof v === "object" && v !== null
    && (v as { jsonrpc?: unknown }).jsonrpc === "2.0"
    && (v as { method?: unknown }).method === method
    && (typeof (v as { id?: unknown }).id === "number"
      || typeof (v as { id?: unknown }).id === "string");
}

function isUnsupportedServerRequest(v: unknown): v is JsonRpcNotification & { id: number | string } {
  if (typeof v !== "object" || v === null) return false;
  const request = v as { jsonrpc?: unknown; method?: unknown; id?: unknown };
  return request.jsonrpc === "2.0" && typeof request.method === "string"
    && request.method !== "roots/list"
    && (typeof request.id === "number" || typeof request.id === "string");
}

function isNotification(v: unknown): v is JsonRpcNotification {
  if (typeof v !== "object" || v === null) return false;
  const msg = v as { jsonrpc?: unknown; method?: unknown; id?: unknown };
  return (
    msg.jsonrpc === "2.0" &&
    typeof msg.method === "string" &&
    msg.method.length > 0 &&
    msg.id === undefined
  );
}

interface JsonRpcServerRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

function isResponse(v: unknown): v is JsonRpcResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    "jsonrpc" in v &&
    (v as { jsonrpc: string }).jsonrpc === "2.0" &&
    "id" in v &&
    (typeof (v as { id: unknown }).id === "number" || typeof (v as { id: unknown }).id === "string")
  );
}

/**
 * Process-wide pool of connected MCP clients, shared by the CLI verbs, the
 * `/mcp` slash command and the resource tools so one server is spawned once.
 */
export class McpClientPool {
  private entries = new Map<string, { client: McpClient; tools: McpTool[] }>();

  register(name: string, client: McpClient, tools: McpTool[] = []): void {
    this.entries.set(name, { client, tools });
  }

  get(name: string): McpClient | undefined {
    return this.entries.get(name)?.client;
  }

  tools(name: string): McpTool[] {
    return this.entries.get(name)?.tools ?? [];
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  async close(name: string): Promise<boolean> {
    const entry = this.entries.get(name);
    if (!entry) return false;
    this.entries.delete(name);
    await entry.client.close().catch(() => {});
    return true;
  }

  async closeAll(): Promise<void> {
    const names = this.names();
    await Promise.all(names.map((name) => this.close(name)));
  }
}

export const mcpPool = new McpClientPool();
