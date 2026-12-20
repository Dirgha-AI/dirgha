/**
 * LSP process adapter boundary.
 *
 * The desktop webview cannot spawn processes directly, so the editor and the
 * server manager receive a `ProcessAdapter`; the native bridge
 * (`desktop/src-tauri/src/lsp.rs`, reached through `desktopProcessAdapter.ts`)
 * is the production implementation, tests inject an in-memory fake LSP
 * server. Because a real process launch is asynchronous, `spawn` and
 * `write`/`kill` return promises — unlike an in-process host, the child is
 * not available until the OS has forked it.
 *
 * The default adapter fails closed with an explicit "LSP unavailable" reason,
 * never a fabricated server.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { LspTransport } from "./jsonRpc";
import { LspUnavailableError } from "./protocol";

export { LspUnavailableError } from "./protocol";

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

/** Adapt a spawned process's stdio to the transport the client consumes. */
export function createProcessTransport(proc: SpawnedProcess): LspTransport {
  const dataListeners = new Set<(chunk: string) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let closedReason: string | null = null;

  const emitClose = (reason: string) => {
    if (closedReason !== null) return;
    closedReason = reason;
    for (const listener of [...closeListeners]) listener(reason);
    closeListeners.clear();
  };

  proc.onData((chunk) => {
    for (const listener of [...dataListeners]) listener(chunk);
  });
  proc.onExit((info) => {
    emitClose(
      info.signal
        ? `LSP server was killed by signal ${info.signal}`
        : `LSP server exited with code ${info.code ?? "unknown"}`,
    );
  });
  proc.onError((error) => emitClose(`LSP server error: ${error.message}`));

  return {
    send(data: string): void {
      if (closedReason !== null) throw new LspUnavailableError(closedReason);
      try {
        void Promise.resolve(proc.write(data)).catch((error: unknown) =>
          emitClose(
            `LSP server error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      } catch (error) {
        emitClose(
          `LSP server error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    onData(listener: (chunk: string) => void): () => void {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener: (reason: string) => void): () => void {
      if (closedReason !== null) {
        const reason = closedReason;
        queueMicrotask(() => listener(reason));
        return () => undefined;
      }
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close(): void {
      if (closedReason !== null) return;
      try {
        void Promise.resolve(proc.kill()).catch(() => undefined);
      } catch {
        /* Process already gone. */
      }
    },
  };
}
