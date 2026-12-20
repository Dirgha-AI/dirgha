/**
 * Opt-in language-server manager.
 *
 * One client per (server, workspace-root). Servers are only launched when
 * `lsp.enabled` is true. Missing binaries, failed launches and repeated
 * crashes degrade to an honest unavailable result: bounded (<1s by default),
 * one notice per key, and never a stream of stderr errors.
 */

import path from "node:path";
import {
  createLspClient,
  type CodeAction,
  type Diagnostic,
  type DocumentSymbol,
  type HoverResult,
  type Location,
  type LspClient,
  type ServerCapabilities,
  type SymbolInfo,
} from "./client.js";
import {
  commandExists,
  findServerRoot,
  resolveLspConfig,
  serverForFile,
  type LspConfig,
  type LspServerConfig,
  type ResolvedLspOptions,
} from "./config.js";
import {
  discoverSourceFiles,
  formatDiagnosticsForContext,
  type FormattedDiagnostics,
} from "./context.js";
import {
  spawnLspTransport,
  type LspLauncher,
} from "./transport.js";

export type LspUnavailableCode =
  | "disabled"
  | "no-server"
  | "not-found"
  | "timeout"
  | "restart-limit"
  | "failed";

export interface LspUnavailable {
  ok: false;
  code: LspUnavailableCode;
  reason: string;
}

export interface LspAvailable {
  ok: true;
  client: LspClient;
  server: LspServerConfig;
  root: string;
  filePath: string;
}

export type LspClientResolution = LspAvailable | LspUnavailable;

export interface DiagnosticsCollection {
  available: boolean;
  reason?: string;
  diagnostics: Record<string, Diagnostic[]>;
}

export interface ContextDiagnostics extends FormattedDiagnostics {
  available: boolean;
  reason?: string;
}

export interface LanguageServerManagerOptions {
  config?: LspConfig;
  /** Direct overrides (mainly for tests). */
  enabled?: boolean;
  servers?: LspServerConfig[];
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  maxRestarts?: number;
  maxDiagnostics?: number;
  maxContextChars?: number;
  maxFiles?: number;
  launcher?: LspLauncher;
  onNotice?: (message: string) => void;
  cwd?: string;
}

interface Entry {
  key: string;
  server: LspServerConfig;
  root: string;
  client: LspClient;
  dead: boolean;
  exitReason?: string;
}

interface KeyState {
  attempts: number;
  notified: boolean;
  permanent?: { code: LspUnavailableCode; reason: string };
  entry?: Entry;
  inflight?: Promise<LspClientResolution>;
  lastError?: string;
}

export class LanguageServerManager {
  private readonly options: ResolvedLspOptions;
  private readonly launcher: LspLauncher;
  private readonly usingDefaultLauncher: boolean;
  private readonly onNotice?: (message: string) => void;
  private readonly cwd: string;
  private readonly entries = new Map<string, Entry>();
  private readonly states = new Map<string, KeyState>();

  constructor(options: LanguageServerManagerOptions = {}) {
    const mergedConfig: LspConfig = {
      ...(options.config ?? {}),
      ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: options.startupTimeoutMs }
        : {}),
      ...(options.diagnosticsTimeoutMs !== undefined
        ? { diagnosticsTimeoutMs: options.diagnosticsTimeoutMs }
        : {}),
      ...(options.shutdownTimeoutMs !== undefined
        ? { shutdownTimeoutMs: options.shutdownTimeoutMs }
        : {}),
      ...(options.maxRestarts !== undefined
        ? { maxRestarts: options.maxRestarts }
        : {}),
      ...(options.maxDiagnostics !== undefined
        ? { maxDiagnostics: options.maxDiagnostics }
        : {}),
      ...(options.maxContextChars !== undefined
        ? { maxContextChars: options.maxContextChars }
        : {}),
      ...(options.maxFiles !== undefined
        ? { maxFiles: options.maxFiles }
        : {}),
    };
    const resolved = resolveLspConfig(mergedConfig);
    if (options.servers) {
      resolved.servers = options.servers.filter((s) => s.enabled !== false);
    }
    this.options = resolved;
    this.launcher = options.launcher ?? spawnLspTransport;
    this.usingDefaultLauncher = options.launcher === undefined;
    this.onNotice = options.onNotice;
    this.cwd = options.cwd ?? process.cwd();
  }

  get config(): ResolvedLspOptions {
    return this.options;
  }

  isEnabled(): boolean {
    return this.options.enabled;
  }

  serverConfigs(): LspServerConfig[] {
    return this.options.servers;
  }

  private noticeOnce(state: KeyState, message: string): void {
    if (state.notified) return;
    state.notified = true;
    this.onNotice?.(message);
  }

  private markPermanent(
    state: KeyState,
    code: LspUnavailableCode,
    reason: string,
    server: LspServerConfig,
  ): void {
    state.permanent = { code, reason };
    state.lastError = reason;
    this.noticeOnce(
      state,
      `[lsp] language server "${server.id}" unavailable: ${reason}`,
    );
  }

  async resolveClient(filePath: string): Promise<LspClientResolution> {
    if (!this.options.enabled) {
      return {
        ok: false,
        code: "disabled",
        reason:
          "language server integration is disabled (enable lsp in config or pass --lsp)",
      };
    }
    const abs = path.resolve(filePath);
    const server = serverForFile(abs, this.options.servers);
    if (!server) {
      return {
        ok: false,
        code: "no-server",
        reason: `no language server configured for ${path.extname(abs) || "this file type"}`,
      };
    }
    const root = findServerRoot(abs, server);
    const key = `${server.id}::${root}`;
    let state = this.states.get(key);
    if (!state) {
      state = { attempts: 0, notified: false };
      this.states.set(key, state);
    }
    if (state.permanent) {
      return { ok: false, code: state.permanent.code, reason: state.permanent.reason };
    }

    const current = state.entry ?? this.entries.get(key);
    if (current) {
      if (!current.dead && current.client.isAlive()) {
        return {
          ok: true,
          client: current.client,
          server,
          root,
          filePath: abs,
        };
      }
      current.dead = true;
      state.entry = undefined;
      this.entries.delete(key);
      state.lastError = state.lastError ?? "server exited unexpectedly";
    }

    if (state.inflight) return state.inflight;

    if (state.attempts > this.options.maxRestarts) {
      const reason =
        state.lastError ??
        `restart limit reached (${this.options.maxRestarts})`;
      this.markPermanent(state, "restart-limit", reason, server);
      return { ok: false, code: "restart-limit", reason };
    }

    const task = this.launch(key, server, root, state, abs);
    state.inflight = task;
    try {
      return await task;
    } finally {
      if (state.inflight === task) state.inflight = undefined;
    }
  }

  private async launch(
    key: string,
    server: LspServerConfig,
    root: string,
    state: KeyState,
    filePath: string,
  ): Promise<LspClientResolution> {
    state.attempts += 1;

    if (
      this.usingDefaultLauncher &&
      !commandExists(server.command)
    ) {
      const reason = `command "${server.command}" not found`;
      this.markPermanent(state, "not-found", reason, server);
      return { ok: false, code: "not-found", reason };
    }

    let entry: Entry | undefined;
    try {
      const client = await createLspClient(
        server.id,
        server.command,
        server.args ?? [],
        root,
        this.cwd,
        {
          launcher: this.launcher,
          requestTimeoutMs: this.options.requestTimeoutMs,
          startupTimeoutMs: this.options.startupTimeoutMs,
          shutdownTimeoutMs: this.options.shutdownTimeoutMs,
          diagnosticsTimeoutMs: this.options.diagnosticsTimeoutMs,
          ...(server.env ? { env: server.env } : {}),
          ...(server.languageId ? { languageId: server.languageId } : {}),
          ...(server.languageIds ? { languageIds: server.languageIds } : {}),
          onExit: () => {
            if (entry) entry.dead = true;
          },
          onError: () => {
            if (entry) entry.dead = true;
          },
        },
      );
      entry = {
        key,
        server,
        root,
        client,
        dead: !client.isAlive(),
      };
      state.entry = entry;
      this.entries.set(key, entry);
      return { ok: true, client, server, root, filePath };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const isNotFound = /ENOENT|not found|not installed|spawn .* ENOENT/i.test(
        raw,
      );
      const isTimeout = /timed out|timeout/i.test(raw);
      const code: LspUnavailableCode = isNotFound
        ? "not-found"
        : isTimeout
          ? "timeout"
          : "failed";
      state.lastError = raw;
      if (isNotFound) {
        this.markPermanent(state, "not-found", raw, server);
      } else if (state.attempts > this.options.maxRestarts) {
        this.markPermanent(state, code, raw, server);
      } else {
        this.noticeOnce(
          state,
          `[lsp] language server "${server.id}" unavailable: ${raw}`,
        );
      }
      return { ok: false, code, reason: raw };
    }
  }

  async getClientForFile(filePath: string): Promise<LspClientResolution> {
    return this.resolveClient(filePath);
  }

  async getClients(filePath: string): Promise<LspClient[]> {
    const res = await this.resolveClient(filePath);
    return res.ok ? [res.client] : [];
  }

  async hasClients(filePath: string): Promise<boolean> {
    if (!this.options.enabled) return false;
    const abs = path.resolve(filePath);
    const server = serverForFile(abs, this.options.servers);
    if (!server) return false;
    const root = findServerRoot(abs, server);
    const key = `${server.id}::${root}`;
    const state = this.states.get(key);
    if (state?.permanent) return false;
    const entry = state?.entry ?? this.entries.get(key);
    if (entry && !entry.dead && entry.client.isAlive()) return true;
    if (this.usingDefaultLauncher) return commandExists(server.command);
    return true;
  }

  async capabilitiesForFile(
    filePath: string,
  ): Promise<ServerCapabilities | null> {
    const res = await this.resolveClient(filePath);
    return res.ok ? res.client.capabilities : null;
  }

  async goToDefinition(
    filePath: string,
    line: number,
    character: number,
  ): Promise<Location[]> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return [];
    return res.client.goToDefinition(
      { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
      res.filePath,
    );
  }

  async findReferences(
    filePath: string,
    line: number,
    character: number,
  ): Promise<Location[]> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return [];
    return res.client.findReferences(
      { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
      res.filePath,
    );
  }

  async hover(
    filePath: string,
    line: number,
    character: number,
  ): Promise<HoverResult | null> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return null;
    return res.client.hover(
      { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
      res.filePath,
    );
  }

  async documentSymbols(
    filePath: string,
  ): Promise<(DocumentSymbol | SymbolInfo)[]> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return [];
    return res.client.documentSymbols(res.filePath);
  }

  async codeActions(
    filePath: string,
    line: number,
    character: number,
    endLine?: number,
    endCharacter?: number,
  ): Promise<CodeAction[]> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return [];
    const start = {
      line: Math.max(0, line - 1),
      character: Math.max(0, character - 1),
    };
    const end =
      endLine !== undefined && endCharacter !== undefined
        ? {
            line: Math.max(0, endLine - 1),
            character: Math.max(0, endCharacter - 1),
          }
        : { line: start.line, character: start.character + 1 };
    return res.client.codeActions(start, res.filePath, { start, end });
  }

  async syncDocument(filePath: string, text: string): Promise<boolean> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) return false;
    await res.client.changeFile(res.filePath, text);
    return true;
  }

  async getDiagnosticsForFile(
    filePath: string,
    opts: { text?: string; timeoutMs?: number } = {},
  ): Promise<{
    available: boolean;
    reason?: string;
    diagnostics: Diagnostic[];
  }> {
    const res = await this.resolveClient(filePath);
    if (!res.ok) {
      return { available: false, reason: res.reason, diagnostics: [] };
    }
    try {
      const diagnostics = await res.client.getDiagnosticsForFile(
        res.filePath,
        opts,
      );
      return { available: true, diagnostics };
    } catch (err) {
      return {
        available: false,
        reason: err instanceof Error ? err.message : String(err),
        diagnostics: [],
      };
    }
  }

  async diagnosticsForFiles(
    filePaths: string[],
    opts: { timeoutMs?: number; texts?: Record<string, string> } = {},
  ): Promise<DiagnosticsCollection> {
    const unique = [...new Set(filePaths.map((p) => path.resolve(p)))];
    const textsByPath = new Map<string, string>();
    for (const [key, value] of Object.entries(opts.texts ?? {})) {
      textsByPath.set(path.resolve(key), value);
    }
    const all: Record<string, Diagnostic[]> = {};
    let available = false;
    let firstReason: string | undefined;
    for (const abs of unique) {
      const res = await this.resolveClient(abs);
      if (!res.ok) {
        firstReason = firstReason ?? res.reason;
        continue;
      }
      available = true;
      try {
        const text = textsByPath.get(abs);
        const items = await res.client.getDiagnosticsForFile(abs, {
          ...(text !== undefined ? { text } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        all[abs] = items;
      } catch {
        all[abs] = [];
      }
    }
    return available
      ? { available: true, diagnostics: all }
      : {
          available: false,
          ...(firstReason ? { reason: firstReason } : {}),
          diagnostics: {},
        };
  }

  async collectContextDiagnostics(
    filePaths: string[],
    opts: {
      timeoutMs?: number;
      texts?: Record<string, string>;
      relativeTo?: string;
      maxEntries?: number;
      maxChars?: number;
    } = {},
  ): Promise<ContextDiagnostics> {
    const collection = await this.diagnosticsForFiles(filePaths, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.texts ? { texts: opts.texts } : {}),
    });
    if (!collection.available) {
      return {
        available: false,
        ...(collection.reason ? { reason: collection.reason } : {}),
        text: "",
        entries: [],
        total: 0,
        omitted: 0,
        truncated: false,
      };
    }
    const formatted = formatDiagnosticsForContext(collection.diagnostics, {
      maxEntries: opts.maxEntries ?? this.options.maxDiagnostics,
      maxChars: opts.maxChars ?? this.options.maxContextChars,
      ...(opts.relativeTo ? { relativeTo: opts.relativeTo } : {}),
    });
    return { available: true, ...formatted };
  }

  async collectWorkspaceContext(
    cwd: string = this.cwd,
    opts: {
      files?: string[];
      relativeTo?: string;
      maxEntries?: number;
      maxChars?: number;
      maxFiles?: number;
    } = {},
  ): Promise<ContextDiagnostics> {
    const files =
      opts.files ??
      discoverSourceFiles(
        cwd,
        this.options.servers,
        opts.maxFiles ?? this.options.maxFiles,
      );
    if (files.length === 0) {
      return {
        available: false,
        reason: "no matching source files",
        text: "",
        entries: [],
        total: 0,
        omitted: 0,
        truncated: false,
      };
    }
    return this.collectContextDiagnostics(files, {
      ...(opts.relativeTo ? { relativeTo: opts.relativeTo } : { relativeTo: cwd }),
      ...(opts.maxEntries !== undefined
        ? { maxEntries: opts.maxEntries }
        : {}),
      ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
    });
  }

  async getDiagnostics(
    filePath?: string,
  ): Promise<Record<string, Diagnostic[]>> {
    if (filePath) {
      const res = await this.diagnosticsForFiles([filePath]);
      return res.diagnostics;
    }
    const all: Record<string, Diagnostic[]> = {};
    for (const entry of this.entries.values()) {
      if (entry.dead || !entry.client.isAlive()) continue;
      try {
        const diags = await entry.client.getDiagnostics();
        for (const [file, items] of Object.entries(diags)) {
          all[file] = (all[file] ?? []).concat(items);
        }
      } catch {
        /* skip dead client */
      }
    }
    return all;
  }

  status(): Array<{
    id: string;
    root: string;
    connected: boolean;
    capabilities: ServerCapabilities;
    restarts: number;
  }> {
    const out: Array<{
      id: string;
      root: string;
      connected: boolean;
      capabilities: ServerCapabilities;
      restarts: number;
    }> = [];
    for (const entry of this.entries.values()) {
      const state = this.states.get(entry.key);
      out.push({
        id: entry.server.id,
        root: entry.root,
        connected: !entry.dead && entry.client.isAlive(),
        capabilities: entry.client.capabilities,
        restarts: Math.max(0, (state?.attempts ?? 1) - 1),
      });
    }
    return out;
  }

  /** Snapshot of unavailable states for `dirgha lsp status`. */
  unavailableStates(): Array<{ key: string; code: string; reason: string }> {
    const out: Array<{ key: string; code: string; reason: string }> = [];
    for (const [key, state] of this.states.entries()) {
      if (state.permanent) {
        out.push({
          key,
          code: state.permanent.code,
          reason: state.permanent.reason,
        });
      }
    }
    return out;
  }

  async shutdown(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.states.clear();
    await Promise.all(
      entries.map((entry) =>
        Promise.race([
          entry.client.shutdown().catch(() => {}),
          new Promise<void>((resolve) =>
            setTimeout(resolve, this.options.shutdownTimeoutMs + 100),
          ),
        ]),
      ),
    );
  }
}
