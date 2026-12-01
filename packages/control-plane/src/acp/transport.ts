/**
 * One ACP agent process and the JSON-RPC pipe to it.
 *
 * The transport owns the three things that go wrong with a child process on a
 * pipe: a frame that never terminates (bounded buffer), a request that never
 * answers (per-request timeout), and a process that outlives its session (tree
 * kill on close, on abort and on the parent's own exit). stderr is kept apart
 * from the protocol stream and ring-buffered, so a crashing agent's complaint
 * is available to the session without ever being parsed as a message.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { buildChildEnv } from "../lib/child-env.ts";
import {
  AcpProtocolError,
  AcpRpcError,
  ACP_ERRORS,
  isJsonRpcRequest,
  isJsonRpcResponse,
  type JsonRpcResponse,
} from "./protocol.ts";

export interface AcpAgentCommand {
  command: string;
  args: string[];
}

export interface AcpTransportHandlers {
  /** `session/update` and any other agent notification. */
  onNotification(method: string, params: unknown): void;
  /** An agent → client request: `session/request_permission`, `fs/*`, … */
  onRequest(method: string, params: unknown): Promise<unknown>;
  onStderr(chunk: string): void;
  onExit(code: number | null, signal: string | null): void;
  /** A frame the host could not parse or route; the session must stop. */
  onFatal(error: AcpProtocolError): void;
}

export interface AcpTransportOptions {
  cwd: string;
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  /** Longest single frame accepted before the stream is declared broken. */
  maxFrameBytes?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FRAME = 4 * 1024 * 1024;
const STDERR_LIMIT = 32 * 1024;

export class AcpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number | string, Pending>();
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private stderrBuffer = "";
  private exitInfo: { code: number | null; signal: string | null } | null = null;

  private readonly agent: AcpAgentCommand;
  private readonly options: AcpTransportOptions;
  private readonly handlers: AcpTransportHandlers;

  constructor(agent: AcpAgentCommand, options: AcpTransportOptions, handlers: AcpTransportHandlers) {
    this.agent = agent;
    this.options = options;
    this.handlers = handlers;
    this.child = spawn(agent.command, agent.args, {
      cwd: options.cwd,
      env: buildChildEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.consume(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-STDERR_LIMIT);
      this.handlers.onStderr(chunk);
    });
    this.child.on("error", (error) => {
      this.failAll(new AcpRpcError(ACP_ERRORS.internalError, `agent process error: ${error.message}`));
      this.handlers.onFatal(new AcpProtocolError(`agent process error: ${error.message}`));
    });
    this.child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.closed = true;
      this.failAll(
        new AcpRpcError(
          ACP_ERRORS.internalError,
          `agent exited before answering (code ${code ?? "null"}, signal ${signal ?? "none"})`,
        ),
      );
      this.handlers.onExit(code, signal);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get stderr(): string {
    return this.stderrBuffer;
  }

  get exited(): { code: number | null; signal: string | null } | null {
    return this.exitInfo;
  }

  get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new AcpRpcError(ACP_ERRORS.internalError, `agent is not running; cannot send ${method}`),
      );
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.requestTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpRpcError(ACP_ERRORS.internalError, `${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** Kill the agent and everything it spawned. Never leaves an orphan. */
  async close(reason = "session closed"): Promise<AcpProtocolError | null> {
    if (this.closed) return null;
    this.closed = true;
    this.failAll(new AcpRpcError(ACP_ERRORS.internalError, `session closed: ${reason}`));
    const pid = this.child.pid;
    try {
      this.child.stdin.end();
    } catch {
      // stdin already gone
    }
    if (pid && process.platform === "win32") {
      // Node cannot kill a process tree on Windows; taskkill can.
      await new Promise<void>((resolve) => {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("exit", () => resolve());
        killer.on("error", () => resolve());
      });
    }
    try {
      this.child.kill("SIGKILL");
    } catch {
      // already reaped
    }
    if (!this.exitInfo) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return null;
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.handlers.onFatal(
        new AcpProtocolError(`could not write to the agent: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    const maxFrame = this.options.maxFrameBytes ?? DEFAULT_MAX_FRAME;
    if (this.buffer.length > maxFrame) {
      const broken = new AcpProtocolError(`agent frame exceeded ${maxFrame} bytes without a newline`);
      this.buffer = "";
      void this.close("frame policy");
      this.handlers.onFatal(broken);
      return;
    }
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index === -1) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      this.route(line);
    }
  }

  private route(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      this.handlers.onFatal(new AcpProtocolError("agent wrote a frame that is not JSON", line.slice(0, 400)));
      return;
    }

    if (isJsonRpcResponse(message)) {
      this.settle(message);
      return;
    }
    if (isJsonRpcRequest(message)) {
      void this.answer(message.id, message.method, message.params);
      return;
    }
    // A notification the host does not model is dropped, not fatal: agents may
    // use newer optional capabilities.
    const method = (message as { method?: unknown }).method;
    if (typeof method === "string") {
      this.handlers.onNotification(method, (message as { params?: unknown }).params);
      return;
    }
    this.handlers.onFatal(new AcpProtocolError("agent wrote a frame with no method, id or result", line.slice(0, 400)));
  }

  private settle(response: JsonRpcResponse): void {
    const key = response.id;
    if (key === null || key === undefined) return;
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    if (response.error) {
      entry.reject(new AcpRpcError(response.error.code, response.error.message, response.error.data));
    } else {
      entry.resolve(response.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpRpcError ? error.code : ACP_ERRORS.internalError;
      const message = error instanceof Error ? error.message : String(error);
      this.write({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
