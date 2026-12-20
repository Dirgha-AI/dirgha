/**
 * The Desktop `ProcessAdapter` over the native LSP bridge.
 *
 * Spawns the allowlisted language server through `lsp_spawn`, streams its
 * stdout/stderr/exits in as `deepcode://lsp-stdout` / `deepcode://lsp-stderr` /
 * `deepcode://lsp-exit` events, and writes or kills it through
 * `lsp_write` / `lsp_kill`. The renderer only names a `(command, args)` pair;
 * `desktop/src-tauri/src/lsp.rs` refuses anything outside its allowlist, so
 * no arbitrary process is reachable from the webview.
 *
 * Fail closed: without a Tauri host, `resolveLspProcessAdapter()` returns the
 * unavailable adapter (`lsp unavailable`), and an `env` override is refused
 * because the native bridge owns the process environment.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  LspUnavailableError,
  unavailableLspProcessAdapter,
  type ProcessAdapter,
  type SpawnSpec,
  type SpawnedProcess,
} from "./processAdapter";

export type LspInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

/** A Tauri event listen: returns an unsubscribe function. */
export type LspListen = (
  event: string,
  handler: (payload: Record<string, unknown>) => void,
) => Promise<() => void>;

export function hasTauriHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

interface SpawnResult {
  handle: number;
}

interface StreamEvent {
  handle: number;
  line: string;
}

interface ExitEvent {
  handle: number;
  code: number | null;
  signal: string | null;
}

/** Subscribe to a handle-scoped stream; returns a synchronous unsubscribe. */
function subscribe(
  listen: LspListen,
  event: string,
  handle: number,
  deliver: (payload: Record<string, unknown>) => void,
): () => void {
  let active = true;
  let unlisten: (() => void) | null = null;
  void listen(event, (payload) => {
    if (active && (payload as { handle?: unknown }).handle === handle) {
      deliver(payload);
    }
  }).then((stop) => {
    unlisten = stop;
    if (!active) stop();
  });
  return () => {
    active = false;
    unlisten?.();
  };
}

function bridgeProcess(
  invoke: LspInvoke,
  listen: LspListen,
  handle: number,
): SpawnedProcess {
  return {
    write(data: string): Promise<void> {
      return invoke("lsp_write", { handle, data }).then(() => undefined);
    },
    onData(listener): () => void {
      return subscribe(listen, "deepcode://lsp-stdout", handle, (payload) => {
        const line = payload.line;
        if (typeof line === "string") listener(line);
      });
    },
    onExit(listener): () => void {
      return subscribe(listen, "deepcode://lsp-exit", handle, (payload) => {
        const code = payload.code;
        const signal = payload.signal;
        listener({
          code: typeof code === "number" ? code : null,
          signal: typeof signal === "string" ? signal : null,
        });
      });
    },
    onError(listener): () => void {
      return subscribe(listen, "deepcode://lsp-stderr", handle, (payload) => {
        const line = payload.line;
        listener(new Error(typeof line === "string" ? line : "LSP server error"));
      });
    },
    kill(): Promise<void> {
      return invoke("lsp_kill", { handle }).then(() => undefined);
    },
  };
}

/** A `ProcessAdapter` over the native bridge, driven by injected primitives. */
export function createDesktopProcessAdapter(
  invoke: LspInvoke,
  listen: LspListen,
): ProcessAdapter {
  return {
    async spawn(spec: SpawnSpec): Promise<SpawnedProcess> {
      if (spec.env && Object.keys(spec.env).length > 0) {
        throw new LspUnavailableError(
          "environment overrides are not supported by the native LSP bridge; the host owns the server environment",
        );
      }
      const result = (await invoke("lsp_spawn", {
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
      })) as SpawnResult;
      if (typeof result.handle !== "number") {
        throw new LspUnavailableError("the LSP bridge returned no process handle");
      }
      return bridgeProcess(invoke, listen, result.handle);
    },
  };
}

/**
 * Resolve the adapter for this build. A document without `__TAURI_INTERNALS__`
 * gets the fail-closed default; a desktop host gets the Tauri-backed adapter.
 */
export function resolveLspProcessAdapter(): ProcessAdapter {
  if (!hasTauriHost()) return unavailableLspProcessAdapter;
  const invoke: LspInvoke = async (command, args) => {
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    return tauriInvoke(command, args);
  };
  const listen: LspListen = async (event, handler) => {
    const { listen: tauriListen } = await import("@tauri-apps/api/event");
    const unlisten = await tauriListen<Record<string, unknown>>(event, (msg) =>
      handler(msg.payload),
    );
    return () => void unlisten();
  };
  return createDesktopProcessAdapter(invoke, listen);
}