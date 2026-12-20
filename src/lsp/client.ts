/**
 * Stdio JSON-RPC language-server client.
 *
 * Framing follows the Language Server Protocol: each message is prefixed
 * with `Content-Length: <bytes>\r\n\r\n`. All timers are bounded and
 * cleared on settlement; server stderr is never forwarded to the terminal.
 */

import type { ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs/promises";
import {
  childProcessTransport,
  spawnLspTransport,
  type LspLauncher,
  type LspTransport,
} from "./transport.js";

// ── JSON-RPC 2.0 types ─────────────────────────────────────────────────────
interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type RpcMessage = RpcRequest | RpcNotification | RpcResponse;

// ── LSP domain types ───────────────────────────────────────────────────────
export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Location {
  uri: string;
  range: Range;
}

export interface Diagnostic {
  range: Range;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface SymbolInfo {
  name: string;
  kind: number;
  location: Location;
  containerName?: string;
}

export interface DocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
}

export interface HoverResult {
  contents:
    | { language?: string; value: string }
    | { language?: string; value: string }[]
    | string;
  range?: Range;
}

export interface CodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edit?: unknown;
  command?: unknown;
  disabled?: { reason: string };
}

export interface ServerCapabilities {
  textDocumentSync?: number | { change?: number; openClose?: boolean };
  definitionProvider?: boolean | object;
  referencesProvider?: boolean | object;
  hoverProvider?: boolean | object;
  documentSymbolProvider?: boolean | object;
  codeActionProvider?: boolean | object;
  [key: string]: unknown;
}

// ── Symbol kind labels ─────────────────────────────────────────────────────
const SYMBOL_KIND_LABELS: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter",
};

export function symbolKindLabel(kind: number): string {
  return SYMBOL_KIND_LABELS[kind] ?? `Kind(${kind})`;
}

// ── JSON-RPC message framing ───────────────────────────────────────────────
class JsonRpcSplitter {
  private buffer: Buffer = Buffer.alloc(0);

  transform(chunk: Buffer | string): RpcMessage[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming;
    const messages: RpcMessage[] = [];

    while (true) {
      const headerEndCrlf = this.buffer.indexOf("\r\n\r\n");
      const headerEndLf = this.buffer.indexOf("\n\n");
      let headerEnd = headerEndCrlf;
      let sepLen = 4;
      if (headerEnd === -1 || (headerEndLf !== -1 && headerEndLf < headerEnd)) {
        if (headerEndLf === -1) break;
        headerEnd = headerEndLf;
        sepLen = 2;
      }
      if (headerEnd === -1) break;

      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + sepLen);
        continue;
      }
      const contentLength = parseInt(match[1], 10);
      const bodyStart = headerEnd + sepLen;
      if (this.buffer.length < bodyStart + contentLength) break;

      const body = this.buffer
        .subarray(bodyStart, bodyStart + contentLength)
        .toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + contentLength);

      try {
        messages.push(JSON.parse(body) as RpcMessage);
      } catch {
        /* skip malformed frame */
      }
    }
    return messages;
  }
}

// ── LSP Connection ─────────────────────────────────────────────────────────
export interface LspConnection {
  sendRequest<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  sendNotification(method: string, params?: unknown): Promise<void>;
  onNotification(method: string, handler: (params: unknown) => void): void;
  rejectAllPending(reason: string): void;
  dispose(): void;
}

const LSP_REQUEST_TIMEOUT_MS = 30_000;

export interface LspConnectionOptions {
  requestTimeoutMs?: number;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError?: (err: Error) => void;
}

function asTransport(procOrTransport: ChildProcess | LspTransport): LspTransport {
  if (
    typeof (procOrTransport as LspTransport).write === "function" &&
    typeof (procOrTransport as LspTransport).onData === "function"
  ) {
    return procOrTransport as LspTransport;
  }
  return childProcessTransport(procOrTransport as ChildProcess);
}

export function createLspConnection(
  procOrTransport: ChildProcess | LspTransport,
  opts: LspConnectionOptions = {},
): LspConnection {
  const transport = asTransport(procOrTransport);
  const notificationHandlers = new Map<string, (params: unknown) => void>();
  const pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
      method: string;
    }
  >();
  let nextId = 1;
  let disposed = false;
  const splitter = new JsonRpcSplitter();
  const defaultTimeout = opts.requestTimeoutMs ?? LSP_REQUEST_TIMEOUT_MS;

  function sendRaw(raw: string) {
    const header = `Content-Length: ${Buffer.byteLength(raw)}\r\n\r\n`;
    transport.write(header + raw);
  }

  function handleMessage(msg: RpcMessage) {
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const handler = pending.get(msg.id);
      if (handler) {
        pending.delete(msg.id);
        if (handler.timer) clearTimeout(handler.timer);
        if (msg.error) {
          handler.reject(new Error(msg.error.message));
        } else {
          handler.resolve(msg.result);
        }
      }
      return;
    }
    if ("method" in msg && !("id" in msg)) {
      const handler = notificationHandlers.get(msg.method);
      if (handler) handler(msg.params);
    }
  }

  transport.onData((chunk) => {
    for (const msg of splitter.transform(chunk)) handleMessage(msg);
  });

  function rejectAllPending(reason: string) {
    for (const [, handler] of pending) {
      if (handler.timer) clearTimeout(handler.timer);
      handler.reject(new Error(reason));
    }
    pending.clear();
  }

  transport.onExit((code, signal) => {
    const reason =
      signal != null
        ? `LSP server killed by signal ${signal}`
        : `LSP server exited with code ${code}`;
    rejectAllPending(reason);
    opts.onExit?.(code, signal);
  });
  transport.onError((err) => {
    rejectAllPending(`LSP server error: ${err.message}`);
    opts.onError?.(err);
  });

  return {
    sendRequest<T>(
      method: string,
      params?: unknown,
      timeoutMs?: number,
    ): Promise<T> {
      if (disposed) {
        return Promise.reject(new Error("LSP connection disposed"));
      }
      const id = nextId++;
      const effectiveTimeout = timeoutMs ?? defaultTimeout;
      const request = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
      return new Promise<T>((resolve, reject) => {
        const timer =
          effectiveTimeout > 0
            ? setTimeout(() => {
                if (pending.has(id)) {
                  pending.delete(id);
                  reject(
                    new Error(
                      `LSP request ${method} timed out after ${effectiveTimeout}ms`,
                    ),
                  );
                }
              }, effectiveTimeout)
            : undefined;
        pending.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          ...(timer ? { timer } : {}),
          method,
        });
        sendRaw(request);
      });
    },

    sendNotification(method: string, params?: unknown): Promise<void> {
      if (disposed) return Promise.reject(new Error("LSP connection disposed"));
      sendRaw(JSON.stringify({ jsonrpc: "2.0", method, params }));
      return Promise.resolve();
    },

    onNotification(method: string, handler: (params: unknown) => void) {
      notificationHandlers.set(method, handler);
    },

    rejectAllPending,

    dispose() {
      disposed = true;
      rejectAllPending("LSP connection disposed");
      notificationHandlers.clear();
    },
  };
}

// ── LSP Client ─────────────────────────────────────────────────────────────
export interface LspClient {
  serverId: string;
  root: string;
  capabilities: ServerCapabilities;
  openFile(filePath: string, text?: string): Promise<void>;
  changeFile(filePath: string, text: string): Promise<void>;
  goToDefinition(pos: Position, filePath: string): Promise<Location[]>;
  findReferences(pos: Position, filePath: string): Promise<Location[]>;
  hover(pos: Position, filePath: string): Promise<HoverResult | null>;
  documentSymbols(filePath: string): Promise<(DocumentSymbol | SymbolInfo)[]>;
  codeActions(
    pos: Position,
    filePath: string,
    range?: Range,
  ): Promise<CodeAction[]>;
  getDiagnostics(): Promise<Record<string, Diagnostic[]>>;
  getDiagnosticsForFile(
    filePath: string,
    opts?: { text?: string; timeoutMs?: number },
  ): Promise<Diagnostic[]>;
  isAlive(): boolean;
  shutdown(): Promise<void>;
}

export interface LspClientOptions {
  launcher?: LspLauncher;
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
  /** Optional languageId override for single-language servers. */
  languageId?: string;
  /** Per-extension languageId overrides. */
  languageIds?: Record<string, string>;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError?: (err: Error) => void;
  /** Called when the client process exits (unexpectedly or after shutdown). */
  onStderr?: (tail: string) => void;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 750;
const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 500;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 1000;

function uriToPath(uri: string): string {
  if (uri.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(uri).pathname);
    } catch {
      return uri;
    }
  }
  return uri;
}

function raceTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function createLspClient(
  serverId: string,
  command: string,
  args: string[],
  root: string,
  cwd: string,
  options: LspClientOptions = {},
): Promise<LspClient> {
  const startupTimeoutMs =
    options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const diagnosticsTimeoutMs =
    options.diagnosticsTimeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS;

  const launcher = options.launcher ?? spawnLspTransport;
  let alive = false;
  let shuttingDown = false;
  let transport: LspTransport;

  try {
    transport = await raceTimeout(
      Promise.resolve(
        launcher({
          serverId,
          command,
          args,
          cwd: cwd || root,
          ...(options.env ? { env: options.env } : {}),
        }),
      ),
      startupTimeoutMs,
      `LSP launch timeout for ${serverId}`,
    );
  } catch (err) {
    throw new Error(
      `LSP server ${serverId} failed to start: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let connection!: LspConnection;
  const diagnostics = new Map<string, Diagnostic[]>();
  const waiters = new Map<
    string,
    Array<{ resolve: (d: Diagnostic[]) => void; timer: ReturnType<typeof setTimeout> }>
  >();

  const resolveWaiters = (filePath: string, items: Diagnostic[]) => {
    const list = waiters.get(filePath);
    if (!list) return;
    waiters.delete(filePath);
    for (const waiter of list) {
      clearTimeout(waiter.timer);
      waiter.resolve(items);
    }
  };

  connection = createLspConnection(transport, {
    requestTimeoutMs,
    onExit: (code, signal) => {
      alive = false;
      options.onExit?.(code, signal);
    },
    onError: (err) => {
      alive = false;
      options.onError?.(err);
    },
  });

  connection.onNotification(
    "textDocument/publishDiagnostics",
    (params: unknown) => {
      const p = params as { uri?: string; diagnostics?: Diagnostic[] };
      if (!p || typeof p.uri !== "string") return;
      const fpath = uriToPath(p.uri);
      const items = Array.isArray(p.diagnostics) ? p.diagnostics : [];
      diagnostics.set(fpath, items);
      resolveWaiters(fpath, items);
    },
  );

  let initResult: { capabilities: ServerCapabilities };
  try {
    initResult = await raceTimeout(
      connection.sendRequest<{ capabilities: ServerCapabilities }>(
        "initialize",
        {
          processId: process.pid,
          rootUri: pathToFileURL(root).href,
          workspaceFolders: [
            { name: "workspace", uri: pathToFileURL(root).href },
          ],
          capabilities: {
            textDocument: {
              synchronization: { didOpen: true, didChange: true },
              definition: { linkSupport: true },
              references: {},
              hover: { contentFormat: ["plaintext", "markdown"] },
              documentSymbol: {
                hierarchicalDocumentSymbolSupport: true,
              },
              codeAction: {
                codeActionLiteralSupport: true,
                resolveSupport: { properties: ["edit"] },
              },
              publishDiagnostics: {},
            },
            workspace: {
              configuration: true,
              workspaceFolders: true,
              symbol: {},
            },
          },
        },
        startupTimeoutMs,
      ),
      startupTimeoutMs,
      `LSP initialize timeout for ${serverId}`,
    );
  } catch (err) {
    connection.dispose();
    transport.kill();
    throw new Error(
      `LSP server ${serverId} failed to initialize: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  alive = true;
  const capabilities = initResult?.capabilities ?? {};
  try {
    await connection.sendNotification("initialized", {});
    await connection.sendNotification("workspace/didChangeConfiguration", {
      settings: {},
    });
  } catch (err) {
    alive = false;
    connection.dispose();
    transport.kill();
    throw err;
  }

  const opened = new Map<string, { version: number; languageId: string }>();

  async function openFile(filePath: string, text?: string): Promise<void> {
    const existing = opened.get(filePath);
    if (existing) {
      if (text !== undefined) await changeFile(filePath, text);
      return;
    }
    let content = text;
    if (content === undefined) {
      try {
        content = await fs.readFile(filePath, "utf8");
      } catch {
        content = "";
      }
    }
    const languageId =
      options.languageId ??
      options.languageIds?.[path.extname(filePath)] ??
      guessLanguageId(filePath);
    opened.set(filePath, { version: 1, languageId });
    await connection.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri: pathToFileURL(filePath).href,
        languageId,
        version: 1,
        text: content,
      },
    });
  }

  async function changeFile(filePath: string, text: string): Promise<void> {
    const existing = opened.get(filePath);
    if (!existing) {
      await openFile(filePath, text);
      return;
    }
    existing.version += 1;
    await connection.sendNotification("textDocument/didChange", {
      textDocument: {
        uri: pathToFileURL(filePath).href,
        version: existing.version,
      },
      contentChanges: [{ text }],
    });
  }

  function waitForPublish(
    filePath: string,
    timeoutMs: number,
  ): Promise<Diagnostic[]> {
    return new Promise<Diagnostic[]>((resolve) => {
      const timer = setTimeout(() => {
        const list = waiters.get(filePath);
        if (list) {
          const next = list.filter((w) => w.timer !== timer);
          if (next.length) waiters.set(filePath, next);
          else waiters.delete(filePath);
        }
        resolve(diagnostics.get(filePath) ?? []);
      }, timeoutMs);
      const list = waiters.get(filePath) ?? [];
      list.push({ resolve, timer });
      waiters.set(filePath, list);
    });
  }

  const client: LspClient = {
    serverId,
    root,
    capabilities,

    openFile,
    changeFile,

    async goToDefinition(pos: Position, filePath: string): Promise<Location[]> {
      await openFile(filePath);
      const result = await connection.sendRequest<
        Location[] | Location | null
      >("textDocument/definition", {
        textDocument: { uri: pathToFileURL(filePath).href },
        position: { line: pos.line, character: pos.character },
      });
      if (!result) return [];
      const arr = Array.isArray(result) ? result : [result];
      return arr.filter(Boolean).map((loc) => {
        const raw = loc as unknown as {
          targetUri?: string;
          targetRange?: Range;
          uri?: string;
          range?: Range;
        };
        return {
          uri: uriToPath(raw.targetUri ?? raw.uri ?? ""),
          range: (raw.targetRange ?? raw.range) as Range,
        };
      });
    },

    async findReferences(
      pos: Position,
      filePath: string,
    ): Promise<Location[]> {
      await openFile(filePath);
      const result = await connection.sendRequest<Location[] | null>(
        "textDocument/references",
        {
          textDocument: { uri: pathToFileURL(filePath).href },
          position: { line: pos.line, character: pos.character },
          context: { includeDeclaration: true },
        },
      );
      if (!result) return [];
      return result.filter(Boolean).map((loc) => {
        const raw = loc as unknown as {
          targetUri?: string;
          targetRange?: Range;
          uri?: string;
          range?: Range;
        };
        return {
          uri: uriToPath(raw.targetUri ?? raw.uri ?? ""),
          range: (raw.targetRange ?? raw.range) as Range,
        };
      });
    },

    async hover(pos: Position, filePath: string): Promise<HoverResult | null> {
      await openFile(filePath);
      return connection.sendRequest<HoverResult | null>("textDocument/hover", {
        textDocument: { uri: pathToFileURL(filePath).href },
        position: { line: pos.line, character: pos.character },
      });
    },

    async documentSymbols(
      filePath: string,
    ): Promise<(DocumentSymbol | SymbolInfo)[]> {
      await openFile(filePath);
      const result = await connection.sendRequest<
        (DocumentSymbol | SymbolInfo)[] | null
      >("textDocument/documentSymbol", {
        textDocument: { uri: pathToFileURL(filePath).href },
      });
      if (!result) return [];
      return result.map((sym) => {
        if ("location" in sym && sym.location && "uri" in sym.location) {
          return {
            ...sym,
            location: { ...sym.location, uri: uriToPath(sym.location.uri) },
          };
        }
        return sym;
      });
    },

    async codeActions(
      pos: Position,
      filePath: string,
      range?: Range,
    ): Promise<CodeAction[]> {
      if (
        capabilities.codeActionProvider === false ||
        capabilities.codeActionProvider === undefined
      ) {
        return [];
      }
      await openFile(filePath);
      const effectiveRange: Range =
        range ??
        ({
          start: pos,
          end: { line: pos.line, character: pos.character + 1 },
        } as Range);
      const current = diagnostics.get(filePath) ?? [];
      const result = await connection.sendRequest<
        (CodeAction | { title?: string })[] | null
      >("textDocument/codeAction", {
        textDocument: { uri: pathToFileURL(filePath).href },
        range: effectiveRange,
        context: { diagnostics: current, triggerKind: 1 },
      });
      if (!result) return [];
      return result
        .filter((a) => a && typeof a.title === "string")
        .map((a) => a as CodeAction);
    },

    async getDiagnostics(): Promise<Record<string, Diagnostic[]>> {
      const result: Record<string, Diagnostic[]> = {};
      for (const [file, diags] of diagnostics.entries()) {
        result[file] = diags;
      }
      return result;
    },

    async getDiagnosticsForFile(
      filePath: string,
      opts: { text?: string; timeoutMs?: number } = {},
    ): Promise<Diagnostic[]> {
      const timeoutMs = opts.timeoutMs ?? diagnosticsTimeoutMs;
      const wait = waitForPublish(filePath, timeoutMs);
      if (opts.text !== undefined) {
        await openFile(filePath, opts.text);
      } else {
        await openFile(filePath);
      }
      return wait;
    },

    isAlive(): boolean {
      return alive;
    },

    async shutdown(): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      alive = false;
      try {
        await raceTimeout(
          connection.sendRequest<null>("shutdown", undefined, shutdownTimeoutMs),
          shutdownTimeoutMs,
          `LSP shutdown timeout for ${serverId}`,
        );
      } catch {
        /* best-effort */
      }
      try {
        await connection.sendNotification("exit");
      } catch {
        /* best-effort */
      }
      connection.dispose();
      transport.kill();
      for (const list of waiters.values()) {
        for (const waiter of list) {
          clearTimeout(waiter.timer);
          waiter.resolve(diagnostics.get("") ?? []);
        }
      }
      waiters.clear();
      options.onStderr?.(transport.stderrTail?.() ?? "");
    },
  };

  return client;
}

/** Fallback languageId for legacy callers that don't pass one. */
function guessLanguageId(filePath: string): string {
  const ext = path.extname(filePath);
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascriptreact",
    ".py": "python",
    ".pyi": "python",
    ".rs": "rust",
    ".go": "go",
    ".json": "json",
    ".md": "markdown",
  };
  return map[ext] ?? "plaintext";
}
