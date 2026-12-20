/**
 * MCP server mode: expose Dirgha tools and resources to an MCP client
 * over stdio (or any `Transport`).
 *
 * The server speaks the same JSON-RPC 2.0 subset the client in
 * `./client.ts` consumes: initialize, tools/list, tools/call,
 * resources/list, resources/read and ping. Requests are handled in
 * arrival order; a tool that throws is reported as a tool result with
 * `isError: true` (matching the MCP spec) rather than killing the
 * session. Unknown methods get a JSON-RPC `-32601` error.
 *
 * Usage from a CLI entry point:
 *
 *   const { registry } = buildToolRegistry();
 *   const { close } = serveStdioMcpServer({
 *     tools: mcpToolsFromRegistry(registry, toolContext),
 *   });
 *
 * The loopback transport pair is the in-process test seam: wire one end
 * to `McpServer` and the other to `DefaultMcpClient` and the full
 * request/response path runs without spawning a process.
 */

import { createInterface, type Interface } from "node:readline";

import type { Transport } from "./transport.js";
import type { McpToolCallResult } from "./client.js";
import type { Tool, ToolContext, ToolRegistry } from "../tools/registry.js";

/** JSON-RPC id: the client in this repo uses numbers; tolerate strings. */
type JsonRpcId = number | string | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/** A resource the server advertises and can read on request. */
export interface McpServerResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  read: () =>
    | McpResourceContent[]
    | Promise<McpResourceContent[]>;
}

/** A tool the server advertises and executes on request. */
export interface McpServerTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  handler: (args: unknown) => McpToolCallResult | Promise<McpToolCallResult>;
}

export interface McpServerOptions {
  serverInfo?: { name: string; version: string };
  /** Protocol version echoed in the initialize result. */
  protocolVersion?: string;
  tools?: McpServerTool[];
  resources?: McpServerResource[];
  /**
   * Gate every tools/call before the handler runs. Returning false
   * yields an `isError: true` tool result and never executes the tool.
   */
  authorizeTool?: (name: string, args: unknown) => boolean | Promise<boolean>;
  /** Diagnostics sink (defaults to stderr). */
  onError?: (message: string) => void;
}

export class McpServer {
  private readonly tools: McpServerTool[];
  private readonly resources: McpServerResource[];
  private readonly serverInfo: { name: string; version: string };
  private readonly protocolVersion: string;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly transport: Transport,
    private readonly opts: McpServerOptions = {},
  ) {
    this.tools = opts.tools ?? [];
    this.resources = opts.resources ?? [];
    this.serverInfo = opts.serverInfo ?? {
      name: "dirgha-mcp",
      version: "0.1.0",
    };
    this.protocolVersion = opts.protocolVersion ?? "2024-11-05";
    this.transport.onMessage((message) => {
      // Serialise handling so responses keep request order and a slow
      // tool cannot interleave with a later list call.
      this.queue = this.queue
        .then(() => this.handleMessage(message))
        .catch((err: unknown) => {
          this.reportError(
            `mcp server handler failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    });
  }

  /** Resolve once every message received so far has been handled. */
  async idle(): Promise<void> {
    await this.queue;
  }

  /**
   * Push a server-initiated notification to the connected client (CLI-36).
   * A notification has no id, so the client routes it to its event channel
   * rather than a pending request. Returns false when the server is closed.
   */
  async notify(method: string, params?: unknown): Promise<boolean> {
    if (this.closed) return false;
    if (!method) throw new Error("MCP notify() requires a method name");
    await this.send({ jsonrpc: "2.0", method, params });
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.transport.close();
  }

  private reportError(message: string): void {
    if (this.opts.onError) this.opts.onError(message);
    else process.stderr.write(`[mcp-server] ${message}\n`);
  }

  private async send(message: unknown): Promise<void> {
    if (this.closed) return;
    try {
      await this.transport.send(message);
    } catch (err) {
      this.reportError(
        `failed to send response: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private respond(id: JsonRpcId, result: unknown): void {
    void this.send({ jsonrpc: "2.0", id, result });
  }

  private respondError(id: JsonRpcId, code: number, message: string): void {
    void this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!isRequest(raw)) return; // responses and malformed frames are ignored
    const { id, method, params } = raw;
    // Notifications (no id) never get a response.
    const isNotification = id === undefined;

    switch (method) {
      case "initialize":
        if (isNotification) return;
        this.respond(id, {
          protocolVersion: this.protocolVersion,
          capabilities: {
            tools: {},
            ...(this.resources.length > 0 ? { resources: {} } : {}),
          },
          serverInfo: this.serverInfo,
        });
        return;

      case "ping":
        if (isNotification) return;
        this.respond(id, {});
        return;

      case "tools/list":
        if (isNotification) return;
        this.respond(id, { tools: this.tools.map(toolDescriptor) });
        return;

      case "tools/call":
        if (isNotification) return;
        await this.handleToolCall(id, params);
        return;

      case "resources/list":
        if (isNotification) return;
        this.respond(id, {
          resources: this.resources.map(resourceDescriptor),
        });
        return;

      case "resources/read":
        if (isNotification) return;
        await this.handleResourceRead(id, params);
        return;

      default:
        // notifications/initialized, notifications/cancelled, ... are
        // silently accepted; unknown *requests* are an error.
        if (isNotification) return;
        this.respondError(id, -32601, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(id: JsonRpcId, params: unknown): Promise<void> {
    const call = params as { name?: unknown; arguments?: unknown } | undefined;
    if (!call || typeof call.name !== "string" || call.name.length === 0) {
      this.respondError(id, -32602, "Invalid params: tools/call requires a tool name");
      return;
    }
    const tool = this.tools.find((t) => t.name === call.name);
    if (!tool) {
      this.respondError(id, -32602, `Unknown tool: ${call.name}`);
      return;
    }
    const args = call.arguments ?? {};
    if (this.opts.authorizeTool) {
      let allowed = false;
      try {
        allowed = await this.opts.authorizeTool(tool.name, args);
      } catch (err) {
        this.respondError(
          id,
          -32603,
          `Authorization failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      if (!allowed) {
        this.respond(id, {
          content: [{ type: "text", text: `Permission denied for tool: ${tool.name}` }],
          isError: true,
        } satisfies McpToolCallResult);
        return;
      }
    }
    try {
      const result = await tool.handler(args);
      // Always put an explicit isError on the wire so clients don't have
      // to guess between undefined and false.
      this.respond(id, { ...result, isError: result.isError ?? false });
    } catch (err) {
      this.respond(id, {
        content: [
          {
            type: "text",
            text: `Tool ${tool.name} failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      } satisfies McpToolCallResult);
    }
  }

  private async handleResourceRead(id: JsonRpcId, params: unknown): Promise<void> {
    const read = params as { uri?: unknown } | undefined;
    if (!read || typeof read.uri !== "string" || read.uri.length === 0) {
      this.respondError(id, -32602, "Invalid params: resources/read requires a uri");
      return;
    }
    const resource = this.resources.find((r) => r.uri === read.uri);
    if (!resource) {
      this.respondError(id, -32602, `Unknown resource: ${read.uri}`);
      return;
    }
    try {
      const contents = await resource.read();
      this.respond(id, { contents });
    } catch (err) {
      this.respondError(
        id,
        -32603,
        `Resource read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function toolDescriptor(tool: McpServerTool): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
  };
}

function resourceDescriptor(resource: McpServerResource): Record<string, unknown> {
  return {
    uri: resource.uri,
    ...(resource.name !== undefined ? { name: resource.name } : {}),
    ...(resource.description !== undefined
      ? { description: resource.description }
      : {}),
    ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
  };
}

function isRequest(value: unknown): value is JsonRpcRequest & { id?: JsonRpcId } {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.jsonrpc === "2.0" && typeof v.method === "string";
}

/**
 * Adapt a local Tool registry into MCP tool descriptors. The caller
 * supplies the execution context (cwd, sandbox, signal) so the server
 * inherits exactly the host policy the CLI session runs under.
 */
export function mcpToolsFromRegistry(
  registry: ToolRegistry,
  ctx: ToolContext,
): McpServerTool[] {
  return registry.list().map((tool: Tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as unknown as Record<string, unknown>,
    handler: async (args: unknown): Promise<McpToolCallResult> => {
      const result = await tool.execute(args, ctx);
      return {
        content: [{ type: "text", text: result.content }],
        isError: result.isError ?? false,
      };
    },
  }));
}

/**
 * Stdio transport for the server side: newline-delimited JSON-RPC on an
 * input stream, JSON lines written to an output stream. Defaults to the
 * process's stdin/stdout, which is what an MCP host spawns.
 */
export class StdioServerTransport implements Transport {
  private readonly output: NodeJS.WritableStream;
  private readonly reader: Interface;
  private handlers: Array<(message: unknown) => void> = [];
  private closeHandlers: Array<() => void> = [];
  private closed = false;

  constructor(opts: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {}) {
    const input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.reader = createInterface({ input, crlfDelay: Infinity });
    this.reader.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return; // malformed frame: drop it, same as the client transport
      }
      for (const handler of this.handlers) handler(parsed);
    });
    this.reader.on("close", () => this.fireClose());
  }

  private fireClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) handler();
  }

  async send(message: unknown): Promise<void> {
    if (this.closed) throw new Error("StdioServerTransport is closed");
    const line = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.output.write(line, (err?: Error | null) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.reader.close();
    this.fireClose();
  }
}

/** One end of an in-process transport pair (see createLoopbackTransportPair). */
class LoopbackTransport implements Transport {
  peer: LoopbackTransport | null = null;
  private handlers: Array<(message: unknown) => void> = [];
  private closeHandlers: Array<() => void> = [];
  private closed = false;

  async send(message: unknown): Promise<void> {
    if (this.closed) throw new Error("Loopback transport is closed");
    const peer = this.peer;
    if (!peer || peer.closed) throw new Error("Loopback peer is closed");
    // Clone so a handler mutating the envelope cannot affect the sender.
    const payload = structuredClone(message);
    queueMicrotask(() => {
      if (peer.closed) return;
      for (const handler of peer.handlers) handler(payload);
    });
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) handler();
    const peer = this.peer;
    if (peer && !peer.closed) {
      peer.closed = true;
      for (const handler of peer.closeHandlers) handler();
    }
  }
}

/**
 * In-memory transport pair for tests: messages sent on one end arrive
 * asynchronously on the other. Closing either end closes both.
 */
export function createLoopbackTransportPair(): [Transport, Transport] {
  const a = new LoopbackTransport();
  const b = new LoopbackTransport();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

export interface ServeStdioMcpOptions extends McpServerOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Run an MCP server over stdio. Returns the server handle plus a close
 * function; the caller owns process lifetime.
 */
export function serveStdioMcpServer(opts: ServeStdioMcpOptions = {}): {
  server: McpServer;
  transport: StdioServerTransport;
  close: () => Promise<void>;
} {
  const transport = new StdioServerTransport({
    ...(opts.input ? { input: opts.input } : {}),
    ...(opts.output ? { output: opts.output } : {}),
  });
  const server = new McpServer(transport, opts);
  return { server, transport, close: () => server.close() };
}
