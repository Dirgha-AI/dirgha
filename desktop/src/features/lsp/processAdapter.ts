/**
 * LSP process adapter boundary.
 *
 * The webview cannot spawn processes, so the editor receives a
 * `ProcessAdapter`. The native bridge (`desktop/src-tauri/src/lsp.rs`,
 * reached through `desktopProcessAdapter.ts`) is one implementation; tests
 * inject an in-memory fake LSP server. Because a real process launch is
 * asynchronous, `spawn` and `write`/`kill` return promises — unlike an
 * in-process host, the child is not available until the OS has forked it.
 *
 * The default adapter fails closed with an explicit "LSP unavailable" reason,
 * never a fabricated server.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ProcessExit {
  code: number | null;
  signal: string | null;
}

/** A running language server, observed and driven through stdio. */
export interface SpawnedProcess {
  write(data: string): Promise<void>;
  onData(listener: (chunk: string) => void): () => void;
  onExit(listener: (info: ProcessExit) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  kill(): Promise<void>;
}

export interface ProcessAdapter {
  spawn(spec: SpawnSpec): Promise<SpawnedProcess>;
}

/** The one error a failed-start surface uses; the UI renders its message. */
export class LspUnavailableError extends Error {
  readonly code = "lsp_unavailable";
  constructor(reason: string) {
    super(reason);
    this.name = "LspUnavailableError";
  }
}

/** Adapter for builds with no process host. `spawn` never fabricates a server. */
export function createUnavailableProcessAdapter(reason: string): ProcessAdapter {
  return {
    async spawn(): Promise<SpawnedProcess> {
      throw new LspUnavailableError(reason);
    },
  };
}

export const DEFAULT_UNAVAILABLE_LSP_REASON =
  "No local process host is configured for language servers in this build.";

export const unavailableLspProcessAdapter: ProcessAdapter =
  createUnavailableProcessAdapter(DEFAULT_UNAVAILABLE_LSP_REASON);