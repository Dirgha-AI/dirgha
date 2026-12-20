/**
 * ACP (Agent Client Protocol) bridge over an injectable stdio transport.
 *
 * Implements the minimal IDE handshake and turn surface:
 *   initialize       → protocol version, agent info, capabilities
 *   session/new      → a fresh session id
 *   session/prompt   → streamed `session/update` notifications, then a result
 *   session/cancel   → abort the in-flight prompt for that session
 *   shutdown         → acknowledge, then close gracefully
 *
 * Messages are newline-delimited JSON-RPC 2.0. The transport is injected so
 * a fake IDE client can drive the bridge in tests (and the real server can
 * pass stdin/stdout). Every prompt has a bounded timeout, and ending the
 * input stream aborts in-flight prompts and resolves `closed`.
 */

import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

export interface AcpTransport {
  input: Readable;
  output: Writable;
}

export interface AcpAgentInfo {
  name: string;
  version: string;
}

export interface AcpAgentCapabilities {
  streaming: boolean;
  tools: boolean;
  loadSession?: boolean;
}

export interface AcpSessionUpdate {
  kind: string;
  [key: string]: unknown;
}

export interface AcpPromptRequest {
  sessionId: string;
  /** Concatenated text blocks from the client prompt. */
  prompt: string;
  /** Aborted on session/cancel, timeout, or disconnect. */
  signal: AbortSignal;
  /** Emit one `session/update` notification to the IDE. */
  sendUpdate: (update: AcpSessionUpdate) => void;
}

export interface AcpPromptResult {
  stopReason: string;
  lastMessage?: string;
}

export type AcpPromptHandler = (request: AcpPromptRequest) => Promise<AcpPromptResult>;

export interface AcpBridgeOptions {
  transport: AcpTransport;
  agentInfo?: AcpAgentInfo;
  promptHandler?: AcpPromptHandler;
  /** Called after session/new allocates an id (wire persistence here). */
  onSessionNew?: (sessionId: string) => void | Promise<void>;
  /** Called when session/cancel aborts a turn. */
  onCancel?: (sessionId: string) => void;
  newSessionId?: () => string;
  protocolVersion?: number;
  /** Per-prompt deadline. 0 disables the timer. Default 30 s. */
  requestTimeoutMs?: number;
  /** Largest accepted JSON-RPC line. Default 1 MiB. */
  maxMessageBytes?: number;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface PendingRequest {
  id: string | number;
  method: string;
  sessionId?: string;
  settled: boolean;
  timer?: NodeJS.Timeout;
  controller: AbortController;
}

const PROMPT_METHOD = 'session/prompt';

/** JSON-RPC error thrown by a handler and relayed with its own code. */
export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

export class AcpBridge {
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly agentInfo: AcpAgentInfo;
  private readonly protocolVersion: number;
  private readonly requestTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private buffer = '';
  private closeStarted = false;
  private started = false;

  constructor(private readonly options: AcpBridgeOptions) {
    this.agentInfo = options.agentInfo ?? { name: 'dirgha', version: '0.0.0' };
    this.protocolVersion = options.protocolVersion ?? 1;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxMessageBytes = options.maxMessageBytes ?? 1024 * 1024;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  start(): this {
    if (this.started) return this;
    this.started = true;
    const { input } = this.options.transport;
    input.setEncoding?.('utf8');
    input.on('data', this.onData);
    input.on('end', this.onEnd);
    input.on('close', this.onEnd);
    input.on('error', this.onEnd);
    return this;
  }

  /** Abort everything in flight, detach listeners, resolve `closed`. */
  async close(): Promise<void> {
    if (this.closeStarted) return this.closed;
    this.closeStarted = true;
    for (const entry of [...this.pending.values()]) {
      this.settle(entry);
      entry.controller.abort('disconnect');
    }
    const { input } = this.options.transport;
    input.off('data', this.onData);
    input.off('end', this.onEnd);
    input.off('close', this.onEnd);
    input.off('error', this.onEnd);
    this.resolveClosed();
    return this.closed;
  }

  private onData = (chunk: string | Buffer): void => {
    if (this.closeStarted) return;
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.ingest(line);
    }
    // Bound only the unterminated remainder, not complete lines already handled.
    if (this.buffer.length > this.maxMessageBytes) {
      this.buffer = '';
      this.replyError(null, -32700, 'Parse error: message exceeds the size limit');
    }
  };

  private onEnd = (): void => {
    void this.close();
  };

  private ingest(line: string): void {
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.replyError(null, -32700, 'Parse error: invalid JSON');
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
      this.replyError(message?.id ?? null, -32600, 'Invalid Request');
      return;
    }
    void this.dispatch(message);
  }

  private async dispatch(request: JsonRpcRequest): Promise<void> {
    const id = request.id ?? null;
    const hasId = id !== null;
    try {
      switch (request.method) {
        case 'initialize':
          if (hasId) {
            this.reply(id, {
              protocolVersion: this.protocolVersion,
              agentInfo: this.agentInfo,
              agentCapabilities: {
                streaming: true,
                tools: true,
                loadSession: false,
              } satisfies AcpAgentCapabilities,
              authMethods: [],
            });
          }
          return;
        case 'session/new': {
          const sessionId = (this.options.newSessionId ?? randomUUID)();
          await this.options.onSessionNew?.(sessionId);
          if (hasId) this.reply(id, { sessionId });
          return;
        }
        case PROMPT_METHOD:
          await this.handlePrompt(request, id);
          return;
        case 'session/cancel': {
          const sessionId = typeof request.params?.sessionId === 'string' ? request.params.sessionId : '';
          this.cancelSession(sessionId);
          if (hasId) this.reply(id, {});
          return;
        }
        case 'shutdown':
          if (hasId) this.reply(id, { ok: true });
          setImmediate(() => {
            void this.close();
          });
          return;
        default:
          if (hasId) this.replyError(id, -32601, `Method not found: ${request.method}`);
      }
    } catch (error) {
      if (hasId) {
        this.replyError(id, error instanceof AcpError ? error.code : -32000, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async handlePrompt(request: JsonRpcRequest, id: string | number | null): Promise<void> {
    if (id === null) return; // prompts are requests, not notifications
    const sessionId = typeof request.params?.sessionId === 'string' ? request.params.sessionId : '';
    if (!sessionId) {
      this.replyError(id, -32602, 'session/prompt requires a sessionId');
      return;
    }

    const handler = this.options.promptHandler;
    if (!handler) {
      this.replyError(id, -32603, 'No prompt handler configured');
      return;
    }

    const blocks = Array.isArray(request.params?.prompt) ? request.params.prompt : [];
    const prompt = blocks
      .map((block) => {
        const text = (block as { text?: unknown } | null)?.text;
        return typeof text === 'string' ? text : '';
      })
      .join('');

    const entry = this.register(id, PROMPT_METHOD, sessionId);
    // A cancel must answer the in-flight prompt even if the handler ignores
    // the signal: settle here so a late handler result is dropped.
    entry.controller.signal.addEventListener(
      'abort',
      () => {
        if (entry.controller.signal.reason === 'cancel' && this.settle(entry)) {
          this.reply(id, { stopReason: 'cancelled', lastMessage: '' });
        }
      },
      { once: true },
    );
    try {
      const result = await handler({
        sessionId,
        prompt,
        signal: entry.controller.signal,
        sendUpdate: (update) => {
          if (this.closeStarted) return;
          this.notify('session/update', { sessionId, update });
        },
      });
      if (!this.settle(entry)) return;
      this.reply(id, { stopReason: result.stopReason, lastMessage: result.lastMessage ?? '' });
    } catch (error) {
      if (!this.settle(entry)) return;
      if (entry.controller.signal.aborted) {
        this.reply(id, { stopReason: 'cancelled', lastMessage: '' });
      } else {
        this.replyError(
          id,
          error instanceof AcpError ? error.code : -32000,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private register(id: string | number, method: string, sessionId?: string): PendingRequest {
    const entry: PendingRequest = {
      id,
      method,
      sessionId,
      settled: false,
      controller: new AbortController(),
    };
    this.pending.set(String(id), entry);
    if (this.requestTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        this.pending.delete(String(id));
        entry.controller.abort('timeout');
        this.replyError(id, -32001, `Request timed out after ${this.requestTimeoutMs} ms: ${method}`);
      }, this.requestTimeoutMs);
      entry.timer.unref?.();
    }
    return entry;
  }

  /** Mark a request finished; false when a timeout/disconnect got there first. */
  private settle(entry: PendingRequest): boolean {
    if (entry.settled) return false;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(String(entry.id));
    return true;
  }

  private cancelSession(sessionId: string): void {
    for (const entry of this.pending.values()) {
      if (entry.method !== PROMPT_METHOD || entry.sessionId !== sessionId) continue;
      entry.controller.abort('cancel');
      this.options.onCancel?.(sessionId);
    }
  }

  private reply(id: string | number | null, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  private replyError(id: string | number | null, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown): void {
    const { output } = this.options.transport;
    if (output.destroyed || output.writableEnded) return;
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The IDE went away mid-write; close() will tear the rest down.
    }
  }
}
