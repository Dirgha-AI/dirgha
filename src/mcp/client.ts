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

export interface McpPromptResult {
  description?: string;
  messages: Array<{ role: string; content: unknown }>;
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
  close(): Promise<void>;
}

export interface InitializeResult {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
}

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
  opts: { discovery?: boolean } = {},
): DefaultMcpClient {
  const transport = "url" in spec
    ? new HttpTransport({
      url: spec.url,
      ...(spec.bearerToken !== undefined ? { bearerToken: spec.bearerToken } : {}),
      ...(spec.bearerProvider !== undefined ? { bearerProvider: spec.bearerProvider } : {}),
      ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
      ...(opts.discovery ? { maxResponseBytes: MCP_DISCOVERY_MAX_BYTES } : {}),
    })
    : new StdioTransport({
      command: spec.command,
      // StdioTransport itself merges these additions with safeEnvironment().
      ...(spec.args !== undefined ? { args: spec.args } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      ...(opts.discovery ? { maxMessageBytes: MCP_DISCOVERY_MAX_BYTES } : {}),
    });
  return new DefaultMcpClient(transport, {
    ...(spec.timeoutMs !== undefined ? { requestTimeoutMs: spec.timeoutMs } : {}),
    ...(opts.discovery ? { maxResponseBytes: MCP_DISCOVERY_MAX_BYTES } : {}),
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
  private requestTimeoutMs: number;
  private notificationHandlers: Array<
    (event: { method: string; params?: unknown }) => void
  > = [];

  private readonly roots: McpRoot[];
  private readonly clientInfo: { name: string; version: string };
  private readonly maxResponseBytes?: number;
  private readonly discovery: boolean;
  private capabilities?: Record<string, unknown>;

  constructor(
    private transport: Transport,
    opts: {
      requestTimeoutMs?: number;
      /** Optional fail-closed byte bound for untrusted discovery replies. */
      maxResponseBytes?: number;
      /** Read-only inspection must honor the server's advertised methods. */
      discovery?: boolean;
      roots?: McpRoot[];
      clientInfo?: { name: string; version: string };
    } = {},
  ) {
    // 30 s default — enough for slow MCP tools, short enough that a
    // server crash during a request can't hang the parent forever.
    // Computer-use servers override this via their server entry's timeoutMs.
    this.requestTimeoutMs =
      opts.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
    this.roots = (opts.roots ?? []).map((root) => ({ ...root }));
    this.clientInfo = opts.clientInfo ?? { name: "dirgha-cli", version: "0.2.0" };
    this.maxResponseBytes = opts.maxResponseBytes;
    this.discovery = opts.discovery === true;
    this.transport.onMessage((msg) => this.handle(msg));
    this.transport.onClose?.((reason) => this.failPending(
      reason ?? new McpError("MCP transport closed", "transport-error"),
    ));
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

  private failPending(reason: Error): void {
    for (const [, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(reason);
    }
    this.pending.clear();
  }

  async initialize(): Promise<InitializeResult> {
    const result = await this.request<InitializeResult>("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {
        roots: { listChanged: false },
      },
      clientInfo: this.clientInfo,
    });
    // MCP ordering is part of the protocol, not optional CLI bookkeeping.
    // Await the write so later requests cannot overtake this notification.
    await this.transport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    this.capabilities = result.capabilities;
    return result;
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
    return this.request<McpPromptResult>("prompts/get", {
      name,
      arguments: args,
    });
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
    let cursor: string | undefined;
    for (let page = 0; page < MCP_DISCOVERY_PAGE_LIMIT; page += 1) {
      const result = await this.request<
        { [P in K]?: T[] } & { nextCursor?: string }
      >(method, cursor === undefined ? undefined : { cursor });
      items.push(...(result[key] ?? []));
      if (this.maxResponseBytes !== undefined
        && Buffer.byteLength(JSON.stringify(items), "utf8") > this.maxResponseBytes) {
        throw new McpError(
          `MCP discovery result exceeded its ${this.maxResponseBytes}-byte bound (method=${method})`,
          "discovery-output-limit",
        );
      }
      cursor = result.nextCursor;
      if (!cursor) return items;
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

  private async request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const message: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new McpError(
          `MCP request timed out after ${this.requestTimeoutMs}ms (method=${method})`,
          "timeout",
        );
        // Reject with the useful timeout before closing a stream or child can
        // issue a generic transport-close notification.
        reject(error);
        if (this.maxResponseBytes !== undefined) void this.transport.close();
      }, this.requestTimeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
    });
    // A transport send can settle after its request timer rejects. Attach a
    // rejection consumer immediately; it does not alter the caller's promise.
    void promise.catch(() => {});
    try {
      await this.transport.send(message);
    } catch (err) {
      const slot = this.pending.get(id);
      if (!slot) {
        // The response, close handler, or request timer already settled this
        // request. A later write/read failure must not replace that typed error.
        return promise;
      }
      clearTimeout(slot.timer);
      this.pending.delete(id);
      throw err;
    }
    return promise;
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
      pending.reject(new Error(`${raw.error.code}: ${raw.error.message}`));
    else pending.resolve(raw.result);
  }
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

function isRootsListRequest(v: unknown): v is JsonRpcNotification & { id?: number | string | null } {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    (v as { method?: unknown }).method === "roots/list"
  );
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

function isResponse(v: unknown): v is JsonRpcResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    "jsonrpc" in v &&
    (v as { jsonrpc: string }).jsonrpc === "2.0" &&
    "id" in v
  );
}
