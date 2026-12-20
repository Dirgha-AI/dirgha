/**
 * Process adapter boundary. The desktop webview cannot spawn processes
 * directly, so the server manager receives a `ProcessAdapter`; tests inject
 * an in-memory fake LSP server, and the host can wire a real bridge later.
 * The default adapter fails closed with an explicit "LSP unavailable" reason.
 */

import type { LspTransport } from "./jsonRpc";
import { LspUnavailableError } from "./protocol";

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

export interface SpawnedProcess {
  write(data: string): void;
  onData(listener: (chunk: string) => void): () => void;
  onExit(listener: (info: ProcessExit) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  kill(): void;
}

export interface ProcessAdapter {
  spawn(spec: SpawnSpec): SpawnedProcess;
}

/**
 * Default adapter for builds without a process host. It never fabricates a
 * server: the reason reaches the UI as an explicit unavailable state.
 */
export function createUnavailableProcessAdapter(reason: string): ProcessAdapter {
  return {
    spawn(): SpawnedProcess {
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
      proc.write(data);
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
        proc.kill();
      } catch {
        /* Process already gone. */
      }
    },
  };
}
