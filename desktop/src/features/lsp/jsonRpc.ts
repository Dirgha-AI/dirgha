/**
 * JSON-RPC 2.0 connection over an injectable LSP transport.
 *
 * The connection owns request ids, timeouts and cancellation. Timeouts and
 * aborts both notify `$/cancelRequest` so the server can stop work, and both
 * reject the caller with a distinct error type. A transport close rejects
 * every pending request (a crashed server must never leave a promise
 * dangling), and any server-to-client request is answered with
 * method-not-found so a server never blocks waiting on us.
 */

import {
  JSON_RPC_METHOD_NOT_FOUND,
  LspCancelledError,
  LspError,
  LspMessageParser,
  LspTimeoutError,
  LspUnavailableError,
  encodeLspMessage,
  type JsonRpcMessage,
} from "./protocol";

/** Duplex byte stream to a language server (process stdio in production). */
export interface LspTransport {
  send(data: string): void;
  onData(listener: (chunk: string) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
  /** Best-effort kill; used when the client is disposed. */
  close?(): void;
}

export interface LspRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  detachAbort: () => void;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notificationHandlers = new Map<
    string,
    Set<(params: unknown) => void>
  >();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private readonly parser = new LspMessageParser();
  private readonly defaultTimeoutMs: number;
  private readonly unsubscribeData: () => void;
  private readonly unsubscribeClose: () => void;
  private closeReason: string | null = null;

  constructor(
    private readonly transport: LspTransport,
    options: { requestTimeoutMs?: number } = {},
  ) {
    this.defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.unsubscribeData = transport.onData((chunk) => this.receive(chunk));
    this.unsubscribeClose = transport.onClose((reason) => this.close(reason));
  }

  get isClosed(): boolean {
    return this.closeReason !== null;
  }

  request<T>(
    method: string,
    params?: unknown,
    options: LspRequestOptions = {},
  ): Promise<T> {
    if (this.closeReason !== null) {
      return Promise.reject(new LspUnavailableError(this.closeReason));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new LspCancelledError(method));
    }
    const id = this.nextId++;
    const key = String(id);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        settled = true;
        this.pending.delete(key);
      };
      const pending: PendingRequest = {
        method,
        resolve: (value) => {
          if (settled) return;
          finish();
          if (pending.timer) clearTimeout(pending.timer);
          pending.detachAbort();
          resolve(value as T);
        },
        reject: (error) => {
          if (settled) return;
          finish();
          if (pending.timer) clearTimeout(pending.timer);
          pending.detachAbort();
          reject(error);
        },
        timer: null,
        detachAbort: () => undefined,
      };

      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          // Server never answered: cancel remotely so it can stop, then
          // surface the timeout locally.
          this.notifyServerCancel(id);
          pending.reject(new LspTimeoutError(method, timeoutMs));
        }, timeoutMs);
      }

      if (options.signal) {
        const signal = options.signal;
        const onAbort = () => {
          this.notifyServerCancel(id);
          pending.reject(new LspCancelledError(method));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.detachAbort = () =>
          signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(key, pending);
      try {
        this.transport.send(
          encodeLspMessage({ jsonrpc: "2.0", id, method, params }),
        );
      } catch (error) {
        pending.reject(
          new LspUnavailableError(
            `Failed to send ${method}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closeReason !== null) return;
    try {
      this.transport.send(encodeLspMessage({ jsonrpc: "2.0", method, params }));
    } catch {
      // Notifications are fire-and-forget; a dead transport surfaces through
      // the close listener and pending request rejections instead.
    }
  }

  onNotification(
    method: string,
    handler: (params: unknown) => void,
  ): () => void {
    const handlers = this.notificationHandlers.get(method) ?? new Set();
    handlers.add(handler);
    this.notificationHandlers.set(method, handlers);
    return () => handlers.delete(handler);
  }

  onClose(listener: (reason: string) => void): () => void {
    if (this.closeReason !== null) {
      listener(this.closeReason);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  dispose(reason = "LSP connection disposed"): void {
    this.close(reason);
    this.transport.close?.();
  }

  private close(reason: string): void {
    if (this.closeReason !== null) return;
    this.closeReason = reason;
    for (const pending of [...this.pending.values()]) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.detachAbort();
      pending.reject(new LspUnavailableError(reason));
    }
    this.pending.clear();
    this.notificationHandlers.clear();
    this.unsubscribeData();
    this.unsubscribeClose();
    for (const listener of [...this.closeListeners]) listener(reason);
    this.closeListeners.clear();
  }

  private receive(chunk: string): void {
    for (const message of this.parser.push(chunk)) {
      this.handleMessage(message);
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    if ("id" in message && "result" in message && !("method" in message)) {
      this.settle(String(message.id), message.result);
      return;
    }
    if (
      "id" in message &&
      "error" in message &&
      !("method" in message) &&
      message.error
    ) {
      const pending = this.pending.get(String(message.id));
      if (pending) {
        pending.reject(
          new LspError(
            message.error.message,
            message.error.code,
            message.error.data,
          ),
        );
      }
      return;
    }
    if ("method" in message) {
      if ("id" in message) {
        // We host no server-side methods; answer so the server does not hang.
        this.transport.send(
          encodeLspMessage({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: JSON_RPC_METHOD_NOT_FOUND,
              message: `Unsupported request: ${message.method}`,
            },
          }),
        );
        return;
      }
      const handlers = this.notificationHandlers.get(message.method);
      if (handlers) {
        for (const handler of [...handlers]) handler(message.params);
      }
    }
  }

  private settle(id: string, result: unknown): void {
    const pending = this.pending.get(id);
    if (pending) pending.resolve(result);
  }

  private notifyServerCancel(id: number): void {
    if (this.closeReason !== null) return;
    try {
      this.transport.send(
        encodeLspMessage({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } }),
      );
    } catch {
      /* Transport already gone; nothing to cancel. */
    }
  }
}
