/**
 * Minimal MCP client: JSON-RPC 2.0 over a Transport, with request
 * correlation by id and a simple notification fan-out. Sufficient for
 * initialize / tools/list / tools/call and resources/read.
 */

import { Transport } from "./transport.js";

export interface McpClient {
  initialize(): Promise<InitializeResult>;
  /** Subscribe to server-initiated notifications (CLI-36). Returns an unsubscribe fn. */
  onNotification?(handler: (event: { method: string; params?: unknown }) => void): () => void;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, arguments_: unknown): Promise<McpToolCallResult>;
  listResources(): Promise<McpResource[]>;
  readResource(uri: string): Promise<McpResourceContents[]>;
  listPrompts?(): Promise<McpPrompt[]>;
  getPrompt?(name: string, args?: Record<string, string>): Promise<McpPromptResult>;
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

export interface McpPromptMessage {
  role: string;
  content: { type: string; text?: string } | Record<string, unknown>;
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

  constructor(
    private transport: Transport,
    opts: {
      requestTimeoutMs?: number;
      timeouts?: Partial<McpTimeouts>;
      onElicit?: (
        request: McpElicitationRequest,
      ) => Promise<McpElicitationResponse> | McpElicitationResponse;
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
    this.transport.onMessage((msg) => this.handle(msg));
    this.transport.onClose?.(() => this.failPending("transport closed"));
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

  private failPending(reason: string): void {
    for (const [, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(new Error(reason));
    }
    this.pending.clear();
  }

  async initialize(): Promise<InitializeResult> {
    const result = await this.request<InitializeResult>("initialize", {
      protocolVersion: PROBE_PROTOCOL_VERSION,
      capabilities: { tools: {}, elicitation: {} },
      clientInfo: { name: "dirgha-cli", version: "0.2.0" },
    });
    this.negotiatedProtocolVersion = result?.protocolVersion;
    if (typeof result?.instructions === "string" && result.instructions.trim().length > 0) {
      this.serverInstructions = result.instructions.trim();
    }
    return result;
  }

  async listTools(): Promise<McpTool[]> {
    const result = await this.request<{ tools: McpTool[] }>("tools/list");
    return result.tools ?? [];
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
    const result = await this.request<{ resources: McpResource[] }>(
      "resources/list",
    );
    return result.resources ?? [];
  }

  async readResource(uri: string): Promise<McpResourceContents[]> {
    const result = await this.request<{ contents: McpResourceContents[] }>(
      "resources/read",
      { uri },
    );
    return result.contents ?? [];
  }

  async listPrompts(): Promise<McpPrompt[]> {
    const result = await this.request<{ prompts: McpPrompt[] }>("prompts/list");
    return result.prompts ?? [];
  }

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<McpPromptResult> {
    const result = await this.request<McpPromptResult>("prompts/get", {
      name,
      arguments: args,
    });
    return { description: result?.description, messages: result?.messages ?? [] };
  }

  async close(): Promise<void> {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Client closed"));
    }
    this.pending.clear();
    await this.transport.close();
  }

  private async request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const message: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    const timeoutMs = this.timeoutFor(method);
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP request timed out after ${timeoutMs}ms (method=${method})`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
    });
    try {
      await this.transport.send(message);
    } catch (err) {
      const slot = this.pending.get(id);
      if (slot) {
        clearTimeout(slot.timer);
        this.pending.delete(id);
      }
      throw err;
    }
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
    if (isServerRequest(raw)) {
      void this.answerServerRequest(raw);
      return;
    }
    if (!isResponse(raw)) return;
    const pending = this.pending.get(raw.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(raw.id);
    if (raw.error)
      pending.reject(new Error(`${raw.error.code}: ${raw.error.message}`));
    else pending.resolve(raw.result);
  }
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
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
  id: number;
  method: string;
  params?: unknown;
}

function isServerRequest(v: unknown): v is JsonRpcServerRequest {
  if (typeof v !== "object" || v === null) return false;
  const msg = v as { jsonrpc?: unknown; method?: unknown; id?: unknown };
  return (
    msg.jsonrpc === "2.0" &&
    typeof msg.method === "string" &&
    msg.id !== undefined
  );
}

function isResponse(v: unknown): v is JsonRpcResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    "jsonrpc" in v &&
    (v as { jsonrpc: string }).jsonrpc === "2.0" &&
    "id" in v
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
