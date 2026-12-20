/**
 * Tray adapter: bridges the pure tray model to a native tray host.
 *
 * `sync` always produces a full snapshot and reports exactly what happened:
 * `applied`, `unsupported` (no host, or the host refused the model) or
 * `failed` (the host threw). There is no silent no-op: without a host the
 * snapshot itself is `unavailable` with a message key the UI can render.
 */

import {
  buildTraySnapshot,
  markTrayUnavailable,
  type TrayCommand,
  type TrayModelInput,
  type TraySnapshot,
} from "./trayModel";
import type { DesktopOsScope, OsHostResult } from "./types";

export interface TrayNativeHost {
  apply(
    snapshot: TraySnapshot,
  ): Promise<OsHostResult<{ applied: true }>> | OsHostResult<{ applied: true }>;
  onAction(listener: (command: TrayCommand) => void): (() => void) | Promise<() => void>;
}

export type TraySyncStatus = "applied" | "unsupported" | "failed";

export interface TraySyncResult {
  status: TraySyncStatus;
  snapshot: TraySnapshot;
  reason?: string;
}

export type TrayShellInput = Omit<TrayModelInput, "trayHostPresent">;

export interface TrayAdapter {
  readonly hostPresent: boolean;
  sync(input: TrayShellInput): Promise<TraySyncResult>;
  snapshot(): TraySnapshot;
  onAction(listener: (command: TrayCommand) => void): () => void;
  dispose(): void;
}

const INITIAL_INPUT: TrayShellInput = {
  windowVisible: true,
  sessions: [],
  unread: 0,
  canCreateSession: false,
};

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "host-error";
}

export function isTrayNativeHost(value: unknown): value is TrayNativeHost {
  if (!value || typeof value !== "object") return false;
  const host = value as Partial<TrayNativeHost>;
  return typeof host.apply === "function" && typeof host.onAction === "function";
}

export function createTrayAdapter(host: TrayNativeHost | null | undefined): TrayAdapter {
  const present = isTrayNativeHost(host);
  const native = present ? host : null;
  const listeners = new Set<(command: TrayCommand) => void>();
  let stopHostAction: (() => void) | null = null;
  let subscribed = false;
  let hostStopped = false;
  let generation = 0;
  let latest: TraySnapshot = buildTraySnapshot({
    ...INITIAL_INPUT,
    trayHostPresent: present,
  });

  function subscribeToHost(): void {
    if (subscribed || !native) return;
    subscribed = true;
    hostStopped = false;
    generation += 1;
    const mine = generation;
    try {
      const subscription = native.onAction((command) => {
        if (!hostStopped) {
          for (const listener of listeners) listener(command);
        }
      });
      if (typeof subscription === "function") {
        stopHostAction = subscription;
      } else if (subscription && typeof subscription.then === "function") {
        void subscription
          .then((cleanup) => {
            if (hostStopped || mine !== generation) cleanup();
            else stopHostAction = cleanup;
          })
          .catch(() => undefined);
      }
    } catch {
      stopHostAction = null;
    }
  }

  function unsubscribeFromHost(): void {
    if (!native || !subscribed) return;
    hostStopped = true;
    stopHostAction?.();
    stopHostAction = null;
    subscribed = false;
  }

  return {
    hostPresent: present,
    async sync(input) {
      const snapshot = buildTraySnapshot({ ...input, trayHostPresent: present });
      if (!native) {
        latest = snapshot;
        return { status: "unsupported", snapshot, reason: "no-tray-host" };
      }
      try {
        const result = await native.apply(snapshot);
        if (result && typeof result === "object" && result.ok) {
          latest = snapshot;
          return { status: "applied", snapshot };
        }
        if (!result || typeof result !== "object") {
          const failed = markTrayUnavailable(snapshot, "apply-failed");
          latest = failed;
          return { status: "failed", snapshot: failed, reason: "host-error" };
        }
        if (result.reason === "unsupported") {
          const unavailable = markTrayUnavailable(snapshot, "host-unsupported");
          latest = unavailable;
          return {
            status: "unsupported",
            snapshot: unavailable,
            reason: result.message ?? result.reason,
          };
        }
        const failed = markTrayUnavailable(snapshot, "apply-failed");
        latest = failed;
        return {
          status: "failed",
          snapshot: failed,
          reason: result.message ?? result.reason,
        };
      } catch (error) {
        const failed = markTrayUnavailable(snapshot, "apply-failed");
        latest = failed;
        return { status: "failed", snapshot: failed, reason: errorMessage(error) };
      }
    },
    snapshot() {
      return latest;
    },
    onAction(listener) {
      listeners.add(listener);
      if (listeners.size > 0) subscribeToHost();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unsubscribeFromHost();
      };
    },
    dispose() {
      listeners.clear();
      unsubscribeFromHost();
    },
  };
}

/** Pick up the tray host the shell injected, or an honest unsupported adapter. */
export function resolveTrayAdapter(scope: unknown = globalThis): TrayAdapter {
  const host = (scope as DesktopOsScope | null)?.__DIRGHA_DESKTOP__?.tray;
  return createTrayAdapter(host ?? null);
}
