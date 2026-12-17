/**
 * Minimal JSON-RPC stdio client for the Python desktop app-server.
 *
 * This is the CLI's client path for app-server methods (the desktop reaches
 * the same server through Tauri's `rpc_request`). Only Node built-ins are
 * imported, so a subcommand can use it without pulling any voice/computer-use
 * runtime into the CLI process.
 */

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

export type NotificationListener = (
  method: string,
  params: Record<string, unknown>,
) => void;

export interface AppServerClient {
  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  onNotification(listener: NotificationListener): () => void;
  close(): void;
}

export interface StdioClientOptions {
  /** Directory the app-server Python package is importable from. */
  cwd?: string;
  /** Python executable; defaults to $SAVVY_APP_SERVER_PYTHON or python/python3. */
  command?: string;
}

/** Package root resolved from this module's location (src or dist). */
function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function defaultPython(): string {
  const fromEnv = process.env["SAVVY_APP_SERVER_PYTHON"];
  if (fromEnv) return fromEnv;
  return process.platform === "win32" ? "python" : "python3";
}

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
}

export function createStdioAppServerClient(
  options: StdioClientOptions = {},
): AppServerClient {
  const child: ChildProcessWithoutNullStreams = spawn(
    options.command ?? defaultPython(),
    ["-m", "app_server"],
    {
      cwd: options.cwd ?? defaultPackageRoot(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const pending = new Map<number, Pending>();
  const listeners = new Set<NotificationListener>();
  let nextId = 1;

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line: string) => {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = message["id"];
    if (typeof id === "number") {
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      const error = message["error"] as
        | { message?: string; code?: number }
        | undefined;
      if (error) {
        waiter.reject(
          new Error(
            `app-server error ${error.code ?? "?"}: ${error.message ?? "unknown"}`,
          ),
        );
      } else {
        waiter.resolve(
          (message["result"] as Record<string, unknown> | undefined) ?? {},
        );
      }
      return;
    }
    const method = message["method"];
    if (typeof method === "string") {
      const params = (message["params"] as Record<string, unknown>) ?? {};
      for (const listener of listeners) listener(method, params);
    }
  });

  const failAll = (error: Error): void => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("error", (error: Error) => failAll(error));
  child.on("exit", (code: number | null) =>
    failAll(new Error(`app-server exited (${code ?? "signal"})`)),
  );

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      });
    },
    onNotification(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      listeners.clear();
      lines.close();
      if (!child.killed) child.stdin.end();
    },
  };
}
