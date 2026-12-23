import { invoke } from "@tauri-apps/api/core";

import type {
  BrowserAction,
  BrowserBridge,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserPageInfo,
  BrowserScreenshot,
} from "./browserBridge";
import {
  checkPreviewOrigin,
  type PreviewOriginBlockReason,
} from "./previewOrigin";

/**
 * The desktop `BrowserBridge` over the Tauri child webview commands in
 * `desktop/src-tauri/src/browser_bridge.rs`.
 *
 * The origin policy runs here first (the same `previewOrigin.ts` check the
 * panel already uses) so a refusal never reaches the native shell, and the
 * Rust side runs it again on every navigation.
 */

export type BrowserInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export class BrowserBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BrowserBridgeError";
    this.code = code;
  }
}

export const ORIGIN_REFUSAL_CODES: Record<PreviewOriginBlockReason, string> = {
  empty: "BROWSER_URL_EMPTY",
  "invalid-url": "BROWSER_URL_INVALID",
  "unsupported-scheme": "BROWSER_URL_SCHEME_UNSUPPORTED",
  "origin-not-allowed": "BROWSER_ORIGIN_BLOCKED",
};

export function hasTauriHost(): boolean {
  return (
    typeof globalThis !== "undefined" &&
    "__TAURI_INTERNALS__" in (globalThis as Record<string, unknown>)
  );
}

function toBridgeError(cause: unknown): BrowserBridgeError {
  if (cause instanceof BrowserBridgeError) return cause;
  if (cause && typeof cause === "object") {
    const record = cause as { code?: unknown; message?: unknown };
    const code =
      typeof record.code === "string" ? record.code : "BROWSER_BRIDGE_FAILED";
    const message =
      typeof record.message === "string"
        ? record.message
        : typeof cause === "string"
          ? cause
          : JSON.stringify(cause);
    return new BrowserBridgeError(code, message);
  }
  return new BrowserBridgeError(
    "BROWSER_BRIDGE_FAILED",
    cause instanceof Error ? cause.message : String(cause),
  );
}

interface NativeConsoleEntry {
  id: number;
  level: string;
  text: string;
  source?: string | null;
  timestamp?: string;
}

interface NativeScreenshot {
  filename?: string;
  mediaType?: string;
  data: number[] | Uint8Array;
  width: number;
  height: number;
}

function asLevel(level: string): BrowserConsoleLevel {
  if (level === "debug" || level === "warn" || level === "error") {
    return level;
  }
  return "info";
}

export interface TauriBrowserBridgeOptions {
  invoke?: BrowserInvoke;
  allowlist?: readonly string[];
  bounds?: () => BrowserBounds | null;
  /** How often live console listeners poll the page. `0` disables polling. */
  pollMs?: number;
}

export interface TauriBrowserBridge extends BrowserBridge {
  /** Fetch the page console once and notify listeners of new entries. */
  refreshConsole(): Promise<void>;
  /** The allowlist this bridge passes to the native side. */
  readonly allowlist: readonly string[];
}

export function createTauriBrowserBridge(
  options: TauriBrowserBridgeOptions = {},
): TauriBrowserBridge {
  const call: BrowserInvoke = options.invoke ?? (invoke as BrowserInvoke);
  const allowlist = [...(options.allowlist ?? [])];
  const pollMs = options.pollMs ?? 400;
  let history: BrowserConsoleEntry[] = [];
  let seenIds = new Set<number>();
  let listeners = new Set<(entry: BrowserConsoleEntry) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  async function refreshConsole(): Promise<void> {
    if (stopped) return;
    let native: NativeConsoleEntry[];
    try {
      native = await call<NativeConsoleEntry[]>(
        "browser_bridge_console_entries",
      );
    } catch (cause) {
      throw toBridgeError(cause);
    }
    const fresh: BrowserConsoleEntry[] = [];
    for (const item of native ?? []) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      const entry: BrowserConsoleEntry = {
        id: item.id,
        level: asLevel(item.level),
        text: item.text,
        source: item.source ?? null,
        timestamp: item.timestamp ?? "",
      };
      fresh.push(entry);
    }
    if (fresh.length > 0) {
      history = [...history, ...fresh];
      for (const entry of fresh) {
        for (const listener of listeners) listener(entry);
      }
    }
  }

  function stopPolling(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startPolling(): void {
    if (timer !== null || pollMs <= 0 || stopped) return;
    timer = setInterval(() => {
      void refreshConsole().catch(() => {});
    }, pollMs);
  }

  const bridge: TauriBrowserBridge = {
    allowlist,

    async load(url: string): Promise<BrowserPageInfo> {
      const check = checkPreviewOrigin(url, allowlist);
      if (!check.allowed) {
        throw new BrowserBridgeError(
          ORIGIN_REFUSAL_CODES[check.reason],
          check.message,
        );
      }
      try {
        const info = await call<BrowserPageInfo>("browser_bridge_load", {
          url: check.url,
          allowlist,
          bounds: options.bounds?.() ?? null,
        });
        history = [];
        seenIds = new Set<number>();
        return info;
      } catch (cause) {
        throw toBridgeError(cause);
      }
    },

    async runStep(action: BrowserAction): Promise<void> {
      if (action.kind === "navigate") {
        await bridge.load(action.target);
        return;
      }
      try {
        await call<void>("browser_bridge_run_action", {
          action: { kind: action.kind, target: action.target },
        });
      } catch (cause) {
        throw toBridgeError(cause);
      }
    },

    async screenshot(): Promise<BrowserScreenshot> {
      try {
        const artifact = await call<NativeScreenshot>(
          "browser_bridge_screenshot",
        );
        const data =
          artifact.data instanceof Uint8Array
            ? artifact.data
            : Uint8Array.from(artifact.data ?? []);
        return {
          mediaType: "image/png",
          data,
          width: artifact.width,
          height: artifact.height,
        };
      } catch (cause) {
        throw toBridgeError(cause);
      }
    },

    consoleEntries(): readonly BrowserConsoleEntry[] {
      return history;
    },

    onConsole(listener: (entry: BrowserConsoleEntry) => void): () => void {
      listeners.add(listener);
      startPolling();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopPolling();
      };
    },

    setAgentControl(active: boolean): void {
      void Promise.resolve(
        call<void>("browser_bridge_set_agent_control", { active }),
      ).catch(() => {});
    },

    async stop(): Promise<void> {
      stopped = true;
      stopPolling();
      listeners = new Set();
      try {
        await call<void>("browser_bridge_stop");
      } catch (cause) {
        throw toBridgeError(cause);
      } finally {
        history = [];
        seenIds = new Set<number>();
      }
    },

    refreshConsole,
  };

  return bridge;
}
