/**
 * A Model Context Protocol client over the stdio transport.
 *
 * The wire format is JSON-RPC 2.0, one JSON object per line on the child's
 * stdout. stdout carries protocol only: anything the server writes to stderr is
 * captured into a bounded buffer and never parsed, because a server that logs a
 * banner over the protocol stream is a real and common failure.
 *
 * Two properties matter more than features here. Every request has a deadline,
 * including `initialize`, so a server that starts but never answers fails the
 * call instead of hanging the turn. And shutdown kills the child process, so a
 * finished session leaves nothing behind.
 *
 * No SDK: `node:child_process` and `node:crypto` only, like the rest of the
 * package.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { McpError, errorMessage } from "./errors.ts";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** After this much stderr we keep the tail, not the whole log. */
const MAX_STDERR_BYTES = 16 * 1024;
/** How long a killed child gets to die before we stop waiting for it. */
const SHUTDOWN_GRACE_MS = 2_000;

/**
 * Safe OS/runtime variables passed to child MCP servers. Control-plane secrets
 * (DIRGHA_MASTER_KEY, OIDC/OAuth/billing/model keys) stay isolated and are never
 * inherited unless explicitly sealed into `spec.env`.
 */
const SAFE_CHILD_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "APPDATA",
  "LOCALAPPDATA",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "SYSTEMDRIVE",
  "NUMBER_OF_PROCESSORS",
  "OS",
]);

export function buildChildEnv(extra?: Record<string, string>): Record<string, string> {
  const overridden = new Set(Object.keys(extra ?? {}).map((k) => k.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (!SAFE_CHILD_ENV_KEYS.has(upper) || overridden.has(upper)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export interface McpServerSpec {
  /** Executable to spawn, e.g. `node` or a path to a server binary. */
  command: string;
  args?: string[];
  /** Explicit environment for the child on top of the sanitized base env. */
  env?: Record<string, string>;
  cwd?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpServerInfo {
  name: string;
  version: string;
  protocolVersion: string;
  capabilities: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class McpStdioClient {
  readonly spec: McpServerSpec;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stdoutBuffer = "";
  private stderrTail = "";
  private serverInfo: McpServerInfo | null = null;
  private tools: McpToolDefinition[] | null = null;
  private exitReason: string | null = null;
  private stopping = false;

  constructor(spec: McpServerSpec) {
    this.spec = spec;
  }

  get info(): McpServerInfo | null {
    return this.serverInfo;
  }

  /** The child's stderr, bounded. Never part of the protocol. */
  get stderr(): string {
    return this.stderrTail;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get running(): boolean {
    return this.child !== null && this.exitReason === null;
  }

  /**
   * Spawn the server and complete the `initialize` handshake. The deadline
   * covers both: a child that starts and then goes quiet is a connect timeout,
   * not a hung promise.
   */
  async connect(): Promise<McpServerInfo> {
    if (this.child) {
      if (this.serverInfo) return this.serverInfo;
      throw new McpError("mcp_protocol_error", "The MCP client is already starting");
    }
    const timeoutMs = this.spec.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    const child = spawn(this.spec.command, this.spec.args ?? [], {
      cwd: this.spec.cwd,
      env: buildChildEnv(this.spec.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_BYTES);
    });
    child.on("error", (error) => {
      this.failAll(new McpError("mcp_start_failed", `The MCP server could not be started: ${errorMessage(error)}`));
    });
    child.on("exit", (code, signal) => this.onExit(code, signal));

    const initialized = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { roots: { listChanged: false }, sampling: {} },
      clientInfo: { name: "dirgha-control-plane", version: "0.1.0" },
    }, timeoutMs).catch((error: unknown) => {
      throw error instanceof McpError && error.code === "mcp_request_timeout"
        ? new McpError("mcp_connect_timeout", `The MCP server did not complete initialize within ${timeoutMs}ms`)
        : error;
    });

    const result = record(initialized);
    this.serverInfo = {
      name: typeof record(result.serverInfo).name === "string" ? String(record(result.serverInfo).name) : "unknown",
      version: typeof record(result.serverInfo).version === "string" ? String(record(result.serverInfo).version) : "0.0.0",
      protocolVersion: typeof result.protocolVersion === "string" ? result.protocolVersion : MCP_PROTOCOL_VERSION,
      capabilities: record(result.capabilities),
    };
    this.notify("notifications/initialized", {});
    return this.serverInfo;
  }

  /** `tools/list`, following pagination cursors with a bound. */
  async listTools(force = false): Promise<McpToolDefinition[]> {
    if (this.tools && !force) return this.tools;
    const collected: McpToolDefinition[] = [];
    let cursor: string | undefined;
    const timeoutMs = this.spec.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    for (let page = 0; page < 20; page += 1) {
      const result = record(
        await this.request("tools/list", cursor ? { cursor } : {}, timeoutMs),
      );
      const tools = Array.isArray(result.tools) ? result.tools : [];
      for (const entry of tools) {
        const tool = record(entry);
        if (typeof tool.name !== "string" || tool.name.length === 0) continue;
        collected.push({
          name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
        });
      }
      const next = typeof result.nextCursor === "string" && result.nextCursor.length > 0 ? result.nextCursor : undefined;
      if (!next) break;
      cursor = next;
    }
    this.tools = collected;
    return collected;
  }

  /** One `tools/call`. A server error becomes a typed error, not a throw from nowhere. */
  async callTool(name: string, args: unknown): Promise<unknown> {
    const timeoutMs = this.spec.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const result = record(await this.request("tools/call", { name, arguments: args ?? {} }, timeoutMs));
    if (result.isError === true) {
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((entry) => (typeof record(entry).text === "string" ? String(record(entry).text) : ""))
        .join(" ")
        .trim();
      throw new McpError("mcp_tool_error", text.length > 0 ? text.slice(0, 500) : `Tool "${name}" reported an error`);
    }
    return result;
  }

  /**
   * Close stdin, then terminate. SIGTERM first, SIGKILL after the grace period,
   * and resolve only once the child is really gone.
   */
  async shutdown(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.failAll(new McpError("mcp_shutdown", "The MCP session is closing"));

    try {
      child.stdin.end();
    } catch {
      // The pipe may already be gone; the kill below is what matters.
    }
    if (this.exitReason === null) {
      child.kill("SIGTERM");
      const exited = await waitForExit(child, SHUTDOWN_GRACE_MS);
      if (!exited) {
        child.kill("SIGKILL");
        await waitForExit(child, SHUTDOWN_GRACE_MS);
      }
    }
    this.child = null;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private notify(method: string, params: unknown): void {
    if (!this.child || this.exitReason !== null) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.child || this.exitReason !== null) {
      return Promise.reject(
        new McpError("mcp_not_started", this.exitReason ?? "The MCP server is not running"),
      );
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError("mcp_request_timeout", `The MCP server did not answer ${method} within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private write(message: unknown): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) return;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
    // A server that writes a megabyte without a newline is not following the
    // protocol; keep the buffer bounded rather than growing without limit.
    if (this.stdoutBuffer.length > 1_048_576) {
      this.stdoutBuffer = "";
      this.failAll(new McpError("mcp_protocol_error", "The MCP server wrote more than 1 MB without a newline"));
    }
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // A banner or a log line on stdout is not a protocol message. Ignore it:
      // the request deadlines still fail the call if nothing real arrives.
      return;
    }
    const record_ = record(message);
    if (typeof record_.id === "number" && ("result" in record_ || "error" in record_)) {
      const pending = this.pending.get(record_.id);
      if (!pending) return;
      this.pending.delete(record_.id);
      clearTimeout(pending.timer);
      const response = record_ as unknown as JsonRpcResponse;
      if (response.error) {
        pending.reject(
          new McpError("mcp_rpc_error", response.error.message || "The MCP server returned an error", {
            code: response.error.code,
          }),
        );
        return;
      }
      pending.resolve(response.result);
      return;
    }
    // Server-initiated notifications (`notifications/tools/list_changed`, and
    // anything else) are not part of this slice's contract; they are ignored
    // deliberately rather than treated as protocol violations.
    void (message as JsonRpcNotification);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitReason = this.stopping
      ? "The MCP session was closed"
      : `The MCP server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`;
    this.child = null;
    this.failAll(new McpError("mcp_server_exited", this.exitReason));
  }

  private failAll(error: McpError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
