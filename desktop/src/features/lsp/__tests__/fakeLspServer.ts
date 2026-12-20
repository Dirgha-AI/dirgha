/**
 * In-memory fake language server implementing the ProcessAdapter contract.
 * It frames JSON-RPC exactly like a real stdio server (Content-Length over
 * UTF-8) and lets tests script responses, delays, cancellation and crashes.
 */

import {
  LspMessageParser,
  encodeLspMessage,
  type JsonRpcMessage,
} from "../protocol";
import type {
  ProcessAdapter,
  ProcessExit,
  SpawnSpec,
  SpawnedProcess,
} from "../processAdapter";
import type { ServerCapabilities } from "../protocol";

export const NO_RESPONSE = Symbol("no-response");

export type FakeHandler = (
  params: unknown,
  process: FakeServerProcess,
) => unknown | Promise<unknown>;

export interface FakeServerOptions {
  capabilities?: ServerCapabilities;
  spawnError?: Error;
  handlers?: Record<string, FakeHandler>;
}

export const DEFAULT_FAKE_CAPABILITIES: ServerCapabilities = {
  textDocumentSync: 1,
  definitionProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
};

export interface RecordedRequest {
  id: number;
  method: string;
  params: unknown;
}

export interface RecordedNotification {
  method: string;
  params: unknown;
}

export class FakeServerProcess implements SpawnedProcess {
  readonly requests: RecordedRequest[] = [];
  readonly notifications: RecordedNotification[] = [];
  readonly cancelledIds: number[] = [];
  readonly rawSent: string[] = [];
  readonly spec: SpawnSpec;
  exited = false;
  killed = false;
  private readonly parser = new LspMessageParser();
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly exitListeners = new Set<(info: ProcessExit) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly handlers: Map<string, FakeHandler>;

  constructor(spec: SpawnSpec, handlers: Map<string, FakeHandler>) {
    this.spec = spec;
    this.handlers = handlers;
  }

  async write(data: string): Promise<void> {
    if (this.exited) throw new Error("fake server process has exited");
    this.rawSent.push(data);
    for (const message of this.parser.push(data)) {
      this.handleClientMessage(message);
    }
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (info: ProcessExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  async kill(): Promise<void> {
    this.killed = true;
    this.exit({ code: null, signal: "SIGTERM" });
  }

  /** Simulate a server crash (no clean shutdown). */
  crash(info: ProcessExit = { code: 1, signal: null }): void {
    this.exit(info);
  }

  emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) listener(error);
  }

  respond(id: number | string, result: unknown): void {
    if (this.exited) return;
    this.emit(encodeLspMessage({ jsonrpc: "2.0", id, result }));
  }

  respondError(id: number | string, code: number, message: string): void {
    if (this.exited) return;
    this.emit(encodeLspMessage({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  notifyClient(method: string, params?: unknown): void {
    if (this.exited) return;
    this.emit(encodeLspMessage({ jsonrpc: "2.0", method, params }));
  }

  private emit(payload: string): void {
    for (const listener of [...this.dataListeners]) listener(payload);
  }

  private exit(info: ProcessExit): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exitListeners]) listener(info);
  }

  private handleClientMessage(message: JsonRpcMessage): void {
    if ("method" in message) {
      if (message.method === "$/cancelRequest") {
        const id = (message.params as { id?: number } | undefined)?.id;
        if (typeof id === "number") this.cancelledIds.push(id);
        return;
      }
      if ("id" in message) {
        const request = message as { id: number; method: string; params: unknown };
        this.requests.push({
          id: request.id,
          method: request.method,
          params: request.params,
        });
        const handler = this.handlers.get(request.method);
        if (!handler) {
          this.respondError(
            request.id,
            -32601,
            `Method not found: ${request.method}`,
          );
          return;
        }
        Promise.resolve()
          .then(() => handler(request.params, this))
          .then((result) => {
            if (result === NO_RESPONSE) return;
            this.respond(request.id, result);
          })
          .catch((error: unknown) => {
            this.respondError(
              request.id,
              -32603,
              error instanceof Error ? error.message : String(error),
            );
          });
        return;
      }
      this.notifications.push({
        method: message.method,
        params: message.params,
      });
      return;
    }
  }
}

export class FakeLspServer implements ProcessAdapter {
  readonly specs: SpawnSpec[] = [];
  readonly processes: FakeServerProcess[] = [];
  readonly handlers = new Map<string, FakeHandler>();
  private readonly options: FakeServerOptions;

  constructor(options: FakeServerOptions = {}) {
    this.options = options;
    this.handlers.set("initialize", () => ({
      capabilities: this.options.capabilities ?? DEFAULT_FAKE_CAPABILITIES,
      serverInfo: { name: "fake-lsp", version: "1.0.0" },
    }));
    this.handlers.set("shutdown", () => null);
    for (const [method, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(method, handler);
    }
  }

  setHandler(method: string, handler: FakeHandler): void {
    this.handlers.set(method, handler);
  }

  get latest(): FakeServerProcess {
    const process = this.processes[this.processes.length - 1];
    if (!process) throw new Error("fake server has not been spawned");
    return process;
  }

  async spawn(spec: SpawnSpec): Promise<SpawnedProcess> {
    this.specs.push(spec);
    if (this.options.spawnError) throw this.options.spawnError;
    const process = new FakeServerProcess(spec, this.handlers);
    this.processes.push(process);
    return process;
  }
}
