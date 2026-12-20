/**
 * Document sync between the workbench's active file and the language server.
 *
 * The workbench shows one file at a time; this facade keeps exactly that
 * document open (didOpen/didChange/didClose) on the current server. If the
 * manager hands out a different client (restart, language switch), the old
 * document state is stale by definition and the current file is re-opened on
 * the new client.
 */

import type { LspClient } from "./client";
import type { LspServerManager } from "./serverManager";
import type { LspSymbol, Location, Position } from "./protocol";

interface TrackedDocument {
  path: string;
  languageId: string;
  text: string;
}

export class LspWorkspace {
  private document: TrackedDocument | null = null;
  private client: LspClient | null = null;

  constructor(private readonly manager: LspServerManager) {}

  /** Returns the client that currently holds the document open. */
  async syncDocument(
    path: string,
    languageId: string,
    text: string,
  ): Promise<LspClient> {
    const client = await this.manager.ensureClient(languageId);
    if (this.client !== client) {
      // Different server instance: it knows nothing about our documents.
      this.document = null;
      this.client = client;
    }
    const tracked = this.document;
    if (!tracked || tracked.path !== path) {
      if (tracked && tracked.path !== path) client.didClose(tracked.path);
      client.didOpen(path, languageId, text);
      this.document = { path, languageId, text };
      return client;
    }
    if (tracked.languageId !== languageId) {
      client.didClose(path);
      client.didOpen(path, languageId, text);
      this.document = { path, languageId, text };
      return client;
    }
    if (tracked.text !== text) {
      client.didChange(path, text);
      this.document = { path, languageId, text };
    }
    return client;
  }

  closeDocument(path: string): void {
    if (!this.client || this.document?.path !== path) return;
    this.client.didClose(path);
    this.document = null;
  }

  async definition(position: Position, signal?: AbortSignal): Promise<Location[]> {
    const client = await this.requireClient();
    return client.definition(this.requirePath(), position, signal);
  }

  async references(
    position: Position,
    options: { includeDeclaration?: boolean; signal?: AbortSignal } = {},
  ): Promise<Location[]> {
    const client = await this.requireClient();
    return client.references(this.requirePath(), position, options);
  }

  async documentSymbols(signal?: AbortSignal): Promise<LspSymbol[]> {
    const client = await this.requireClient();
    return client.documentSymbols(this.requirePath(), signal);
  }

  async workspaceSymbols(
    query: string,
    signal?: AbortSignal,
  ): Promise<LspSymbol[]> {
    const client = await this.requireClient();
    return client.workspaceSymbols(query, signal);
  }

  async dispose(): Promise<void> {
    if (this.document && this.client) {
      this.client.didClose(this.document.path);
      this.document = null;
    }
    this.client = null;
    await this.manager.stop();
  }

  private requireClient(): Promise<LspClient> {
    if (!this.document) {
      return Promise.reject(
        new Error("No document is open on the language server."),
      );
    }
    return this.syncDocument(this.document.path, this.document.languageId, this.document.text);
  }

  private requirePath(): string {
    if (!this.document) {
      throw new Error("No document is open on the language server.");
    }
    return this.document.path;
  }
}
