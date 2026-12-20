/**
 * Language-server lifecycle manager.
 *
 * Responsibilities: resolve the configured server for a language, spawn it
 * through the injected process adapter (argv-only, no shell), complete the
 * initialize handshake, expose capability detection, and handle crashes with
 * bounded exponential backoff. When the restart budget is exhausted — or a
 * language has no configured server — the state becomes an explicit
 * "unavailable" reason instead of silently retrying forever.
 */

import { LspClient } from "./client";
import {
  createProcessTransport,
  type ProcessAdapter,
  type SpawnedProcess,
} from "./processAdapter";
import {
  LspUnavailableError,
  errorMessage,
  type ServerCapabilities,
} from "./protocol";
import type { LspServerConfig, LspServerRegistry } from "./registry";

export type LspServerStatus =
  | "idle"
  | "starting"
  | "ready"
  | "restarting"
  | "unavailable";

export interface LspServerState {
  status: LspServerStatus;
  languageId: string | null;
  reason: string | null;
  /** Restart attempts consumed for the current language. */
  restarts: number;
  capabilities: ServerCapabilities | null;
}

export interface LspScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultScheduler: LspScheduler = {
  setTimeout(callback, ms) {
    return globalThis.setTimeout(callback, ms);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface LspServerManagerOptions {
  registry: LspServerRegistry;
  adapter: ProcessAdapter;
  workspaceRoot: string;
  maxRestarts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  scheduler?: LspScheduler;
}

interface ActiveServer {
  languageId: string;
  config: LspServerConfig;
  process: SpawnedProcess;
  client: LspClient;
  generation: number;
  unsubscribeClose: () => void;
}

export class LspServerManager {
  private state: LspServerState = {
    status: "idle",
    languageId: null,
    reason: null,
    restarts: 0,
    capabilities: null,
  };
  private readonly listeners = new Set<(state: LspServerState) => void>();
  private readonly scheduler: LspScheduler;
  private readonly maxRestarts: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private active: ActiveServer | null = null;
  private starting: { languageId: string; promise: Promise<LspClient> } | null =
    null;
  private restartTimer: unknown = null;
  private restartsUsed = 0;
  private generation = 0;
  private stopping = false;

  constructor(private readonly options: LspServerManagerOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.maxRestarts = options.maxRestarts ?? 2;
    this.backoffMs = options.backoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 2_000;
  }

  getState(): LspServerState {
    return this.state;
  }

  subscribe(listener: (state: LspServerState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Pure check the UI can call before a request: is a server configured for
   * this language, and is a workspace root available?
   */
  availability(languageId: string): { configured: boolean; reason: string | null } {
    const config = this.options.registry.resolve(languageId);
    if (!config) {
      return {
        configured: false,
        reason: `No LSP server is configured for "${languageId}" (servers are never auto-installed).`,
      };
    }
    if (this.options.workspaceRoot.trim() === "") {
      return {
        configured: false,
        reason: "No workspace root is available for LSP.",
      };
    }
    return { configured: true, reason: null };
  }

  async ensureClient(languageId: string): Promise<LspClient> {
    const availability = this.availability(languageId);
    if (!availability.configured) {
      const reason = availability.reason ?? "LSP is unavailable.";
      this.setState({
        status: "unavailable",
        languageId,
        reason,
        capabilities: null,
      });
      throw new LspUnavailableError(reason);
    }
    const config = this.options.registry.resolve(languageId);
    if (!config) {
      throw new LspUnavailableError("LSP is unavailable.");
    }
    if (
      this.active &&
      this.active.languageId === languageId &&
      this.state.status === "ready"
    ) {
      return this.active.client;
    }
    if (this.starting?.languageId === languageId) {
      return this.starting.promise;
    }
    if (
      this.state.status === "restarting" &&
      this.state.languageId === languageId
    ) {
      throw new LspUnavailableError(
        this.state.reason ?? `LSP server for ${languageId} is restarting.`,
      );
    }
    if (this.active && this.active.languageId !== languageId) {
      await this.stopActive();
    }
    if (this.state.languageId !== languageId) {
      this.restartsUsed = 0;
      this.clearRestartTimer();
    }
    const startPromise = this.startClient(languageId, config, false);
    this.starting = { languageId, promise: startPromise };
    try {
      return await startPromise;
    } finally {
      if (this.starting?.promise === startPromise) this.starting = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.generation += 1;
    this.clearRestartTimer();
    await this.stopActive();
    this.setState({
      status: "idle",
      languageId: null,
      reason: null,
      restarts: 0,
      capabilities: null,
    });
    this.restartsUsed = 0;
    this.stopping = false;
  }

  private async startClient(
    languageId: string,
    config: LspServerConfig,
    isRestart: boolean,
  ): Promise<LspClient> {
    const generation = ++this.generation;
    this.setState({
      status: isRestart ? "restarting" : "starting",
      languageId,
      reason: isRestart ? this.state.reason : null,
      restarts: this.restartsUsed,
      capabilities: null,
    });

    let proc: SpawnedProcess;
    try {
      proc = await this.options.adapter.spawn({
        command: config.command,
        args: [...config.args],
        cwd: this.options.workspaceRoot,
        env: config.env,
      });
    } catch (error) {
      const reason = errorMessage(error);
      if (isRestart) {
        this.scheduleRestart(languageId, config, generation, reason);
      } else {
        this.setState({
          status: "unavailable",
          languageId,
          reason,
          restarts: this.restartsUsed,
          capabilities: null,
        });
      }
      throw new LspUnavailableError(reason);
    }

    const transport = createProcessTransport(proc);
    const client = new LspClient(transport, {
      workspaceRoot: this.options.workspaceRoot,
      requestTimeoutMs: this.options.requestTimeoutMs,
    });
    let committed = false;
    const unsubscribeClose = client.onClose((reason) => {
      if (!committed) return;
      this.handleServerClose(generation, languageId, config, reason);
    });

    try {
      await client.initialize();
    } catch (error) {
      unsubscribeClose();
      client.dispose();
      const reason = errorMessage(error);
      if (this.stopping || generation !== this.generation) {
        throw new LspUnavailableError(reason);
      }
      if (isRestart) {
        this.scheduleRestart(languageId, config, generation, reason);
      } else {
        this.setState({
          status: "unavailable",
          languageId,
          reason,
          restarts: this.restartsUsed,
          capabilities: null,
        });
      }
      throw new LspUnavailableError(reason);
    }

    if (this.stopping || generation !== this.generation) {
      unsubscribeClose();
      await client.shutdown().catch(() => undefined);
      throw new LspUnavailableError("LSP server start was superseded.");
    }

    this.active = {
      languageId,
      config,
      process: proc,
      client,
      generation,
      unsubscribeClose,
    };
    committed = true;
    if (client.connection.isClosed) {
      this.handleServerClose(
        generation,
        languageId,
        config,
        "LSP server closed during startup",
      );
      throw new LspUnavailableError("LSP server closed during startup.");
    }
    this.setState({
      status: "ready",
      languageId,
      reason: null,
      restarts: this.restartsUsed,
      capabilities: client.serverCapabilities,
    });
    return client;
  }

  private handleServerClose(
    generation: number,
    languageId: string,
    config: LspServerConfig,
    reason: string,
  ): void {
    if (this.stopping || generation !== this.generation) return;
    const active = this.active;
    if (!active || active.generation !== generation) return;
    this.active = null;
    active.unsubscribeClose();
    active.client.dispose();
    this.scheduleRestart(languageId, config, generation, reason);
  }

  private scheduleRestart(
    languageId: string,
    config: LspServerConfig,
    generation: number,
    reason: string,
  ): void {
    if (this.stopping || generation !== this.generation) return;
    if (this.restartsUsed >= this.maxRestarts) {
      this.setState({
        status: "unavailable",
        languageId,
        reason: `LSP server for ${languageId} crashed: ${reason}. LSP unavailable after ${this.restartsUsed} restart attempt(s).`,
        restarts: this.restartsUsed,
        capabilities: null,
      });
      return;
    }
    const delay = Math.min(
      this.backoffMs * 2 ** this.restartsUsed,
      this.maxBackoffMs,
    );
    this.restartsUsed += 1;
    this.setState({
      status: "restarting",
      languageId,
      reason: `LSP server for ${languageId} crashed (${reason}); restarting in ${delay}ms.`,
      restarts: this.restartsUsed,
      capabilities: null,
    });
    this.clearRestartTimer();
    this.restartTimer = this.scheduler.setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || generation !== this.generation) return;
      void this.startClient(languageId, config, true).catch(() => undefined);
    }, delay);
  }

  private async stopActive(): Promise<void> {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.unsubscribeClose();
    try {
      await active.client.shutdown();
    } catch {
      active.client.dispose();
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      this.scheduler.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private setState(update: Partial<LspServerState>): void {
    this.state = { ...this.state, ...update };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}
