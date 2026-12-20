/**
 * Minimal LSP client: initialize/capabilities handshake, document lifecycle
 * notifications and the four navigation requests the desktop editor uses
 * (definition, references, document symbols, workspace symbols).
 *
 * Capability checks are explicit: asking an unsupported server for a feature
 * rejects with `LspCapabilityError` instead of pretending the empty result
 * means "nothing found".
 */

import { JsonRpcConnection, type LspTransport } from "./jsonRpc";
import {
  normalizeDefinitionResult,
  normalizeDocumentSymbols,
  normalizeReferenceResult,
  normalizeWorkspaceSymbols,
  pathToFileUri,
} from "./locations";
import {
  LspCapabilityError,
  LspError,
  capabilityEnabled,
  type Location,
  type LspSymbol,
  type Position,
  type ServerCapabilities,
} from "./protocol";

export interface LspClientOptions {
  workspaceRoot: string;
  requestTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
  initializationOptions?: unknown;
}

export interface InitializeResult {
  capabilities?: ServerCapabilities;
  serverInfo?: { name?: string; version?: string };
}

interface OpenDocument {
  uri: string;
  languageId: string;
  version: number;
  text: string;
}

export class LspClient {
  readonly connection: JsonRpcConnection;
  private capabilities: ServerCapabilities | null = null;
  private readonly documents = new Map<string, OpenDocument>();
  private disposed = false;

  constructor(
    transport: LspTransport,
    private readonly options: LspClientOptions,
  ) {
    this.connection = new JsonRpcConnection(transport, {
      requestTimeoutMs: options.requestTimeoutMs,
    });
  }

  get serverCapabilities(): ServerCapabilities | null {
    return this.capabilities;
  }

  get isInitialized(): boolean {
    return this.capabilities !== null;
  }

  get workspaceRoot(): string {
    return this.options.workspaceRoot;
  }

  async initialize(signal?: AbortSignal): Promise<ServerCapabilities> {
    if (this.capabilities) return this.capabilities;
    const rootUri = pathToFileUri(this.options.workspaceRoot, ".");
    const result = await this.connection.request<InitializeResult>(
      "initialize",
      {
        processId: null,
        rootUri,
        rootPath: this.options.workspaceRoot,
        workspaceFolders: [{ uri: rootUri, name: "workspace" }],
        clientInfo: {
          name: this.options.clientName ?? "dirgha-desktop",
          version: this.options.clientVersion ?? "2.1.3",
        },
        capabilities: {
          textDocument: {
            synchronization: { didSave: false, dynamicRegistration: false },
            definition: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
          workspace: { symbol: {} },
        },
        initializationOptions: this.options.initializationOptions,
      },
      { signal },
    );
    this.capabilities = result?.capabilities ?? {};
    this.connection.notify("initialized", {});
    return this.capabilities;
  }

  supports(feature: keyof ServerCapabilities): boolean {
    return capabilityEnabled(this.capabilities?.[feature]);
  }

  documentUri(path: string): string {
    return pathToFileUri(this.options.workspaceRoot, path);
  }

  didOpen(path: string, languageId: string, text: string): void {
    this.assertInitialized();
    const uri = this.documentUri(path);
    this.documents.set(path, { uri, languageId, version: 1, text });
    this.connection.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
  }

  didChange(path: string, text: string): void {
    this.assertInitialized();
    const document = this.documents.get(path);
    if (!document) {
      throw new LspError(
        `Cannot change ${path}: the document is not open.`,
        -32602,
      );
    }
    document.version += 1;
    document.text = text;
    this.connection.notify("textDocument/didChange", {
      textDocument: { uri: document.uri, version: document.version },
      contentChanges: [{ text }],
    });
  }

  didClose(path: string): void {
    const document = this.documents.get(path);
    if (!document) return;
    this.documents.delete(path);
    this.connection.notify("textDocument/didClose", {
      textDocument: { uri: document.uri },
    });
  }

  async definition(
    path: string,
    position: Position,
    signal?: AbortSignal,
  ): Promise<Location[]> {
    this.assertCapability("definitionProvider", "go-to-definition", path);
    const result = await this.connection.request<unknown>(
      "textDocument/definition",
      {
        textDocument: { uri: this.requireOpenUri(path) },
        position,
      },
      { signal },
    );
    return normalizeDefinitionResult(result);
  }

  async references(
    path: string,
    position: Position,
    options: { includeDeclaration?: boolean; signal?: AbortSignal } = {},
  ): Promise<Location[]> {
    this.assertCapability("referencesProvider", "find-references", path);
    const result = await this.connection.request<unknown>(
      "textDocument/references",
      {
        textDocument: { uri: this.requireOpenUri(path) },
        position,
        context: { includeDeclaration: options.includeDeclaration ?? true },
      },
      { signal: options.signal },
    );
    return normalizeReferenceResult(result);
  }

  async documentSymbols(
    path: string,
    signal?: AbortSignal,
  ): Promise<LspSymbol[]> {
    this.assertCapability("documentSymbolProvider", "document-symbols", path);
    const uri = this.requireOpenUri(path);
    const result = await this.connection.request<unknown>(
      "textDocument/documentSymbol",
      { textDocument: { uri } },
      { signal },
    );
    return normalizeDocumentSymbols(result, uri);
  }

  async workspaceSymbols(
    query: string,
    signal?: AbortSignal,
  ): Promise<LspSymbol[]> {
    this.assertCapability("workspaceSymbolProvider", "workspace-symbols");
    const result = await this.connection.request<unknown>(
      "workspace/symbol",
      { query },
      { signal },
    );
    return normalizeWorkspaceSymbols(result);
  }

  onNotification(
    method: string,
    handler: (params: unknown) => void,
  ): () => void {
    return this.connection.onNotification(method, handler);
  }

  onClose(listener: (reason: string) => void): () => void {
    return this.connection.onClose(listener);
  }

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.isInitialized && !this.connection.isClosed) {
      try {
        await this.connection.request("shutdown", null, { timeoutMs: 1_000 });
      } catch {
        // A dead or stubborn server still gets disposed below.
      }
      this.connection.notify("exit", null);
    }
    this.connection.dispose("LSP client shut down");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connection.dispose("LSP client disposed");
  }

  private assertInitialized(): void {
    if (!this.capabilities) {
      throw new LspError(
        "LSP client has not completed the initialize handshake.",
        -32002,
      );
    }
  }

  private assertCapability(
    feature: keyof ServerCapabilities,
    label: string,
    path?: string,
  ): void {
    this.assertInitialized();
    if (!this.supports(feature)) {
      const languageId = (path ? this.documents.get(path)?.languageId : undefined) ?? "workspace";
      throw new LspCapabilityError(label, languageId);
    }
  }

  private requireOpenUri(path: string): string {
    const document = this.documents.get(path);
    if (!document) {
      throw new LspError(
        `Cannot request symbols for ${path}: the document is not open.`,
        -32602,
      );
    }
    return document.uri;
  }
}
