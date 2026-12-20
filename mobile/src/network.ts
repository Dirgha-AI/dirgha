/**
 * Injectable network state adapter for the mobile shell.
 *
 * The app works in a plain browser/PWA (navigator.onLine + window events) and
 * can accept a native plugin-shaped object (for example a Capacitor Network
 * plugin) without importing any native dependency here.
 */

import { removePluginListener } from "./plugin-handle";

export type NetworkConnectionType =
  | "wifi"
  | "cellular"
  | "none"
  | "unknown"
  | (string & {});

export interface NetworkStatus {
  online: boolean;
  connectionType?: NetworkConnectionType;
}

export interface NetworkAdapter {
  getStatus(): NetworkStatus;
  /** Subscribe to changes. The current status is delivered immediately. */
  subscribe(listener: (status: NetworkStatus) => void): () => void;
}

export interface NetworkEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface NavigatorLike {
  onLine?: boolean;
}

export interface NetworkGlobalLike extends NetworkEventTarget {
  navigator?: NavigatorLike;
  Capacitor?: {
    Plugins?: {
      Network?: CapacitorNetworkPluginLike;
    };
  };
}

export interface CapacitorNetworkStatus {
  connected: boolean;
  connectionType?: string;
}

export interface CapacitorNetworkPluginLike {
  getStatus(): Promise<CapacitorNetworkStatus>;
  addListener(
    eventName: "networkStatusChange",
    listener: (status: CapacitorNetworkStatus) => void,
  ):
    | Promise<{ remove(): Promise<void> | void }>
    | { remove(): Promise<void> | void };
}

export interface NetworkAdapterOptions {
  plugin?: CapacitorNetworkPluginLike | null;
  target?: NetworkGlobalLike | null;
  /** Initial status for the plugin adapter until getStatus() resolves. */
  initialStatus?: NetworkStatus;
}

function normaliseConnectionType(type: string | undefined): NetworkConnectionType {
  if (!type) return "unknown";
  return type;
}

function toStatus(status: CapacitorNetworkStatus): NetworkStatus {
  return {
    online: Boolean(status.connected),
    connectionType: normaliseConnectionType(status.connectionType),
  };
}

/**
 * Browser/PWA fallback adapter. Uses navigator.onLine (defaulting to online
 * when the property is unavailable) and listens for online/offline events.
 */
export function createNavigatorNetworkAdapter(
  target?: NetworkEventTarget & { navigator?: NavigatorLike } | null,
): NetworkAdapter {
  const resolvedTarget =
    target ??
    (typeof globalThis !== "undefined" &&
    typeof (globalThis as NetworkGlobalLike).addEventListener === "function"
      ? (globalThis as NetworkGlobalLike)
      : null);

  const readNavigator = (): NavigatorLike | undefined => {
    if (resolvedTarget && "navigator" in resolvedTarget) {
      const candidate = resolvedTarget.navigator;
      if (candidate && typeof candidate.onLine === "boolean") return candidate;
    }
    if (typeof navigator !== "undefined") return navigator;
    return undefined;
  };

  const listeners = new Set<(status: NetworkStatus) => void>();
  let onlineOverride: boolean | null = null;

  const getStatus = (): NetworkStatus => {
    const nav = readNavigator();
    const online =
      onlineOverride !== null
        ? onlineOverride
        : nav && typeof nav.onLine === "boolean"
          ? nav.onLine
          : true;
    return { online, connectionType: online ? "unknown" : "none" };
  };

  const handleOnline = () => {
    onlineOverride = true;
    emit();
  };
  const handleOffline = () => {
    onlineOverride = false;
    emit();
  };

  let attached = false;
  const emit = () => {
    const status = getStatus();
    for (const listener of [...listeners]) listener(status);
  };

  const attach = () => {
    if (attached || !resolvedTarget) return;
    resolvedTarget.addEventListener("online", handleOnline);
    resolvedTarget.addEventListener("offline", handleOffline);
    attached = true;
  };

  const detach = () => {
    if (!attached || !resolvedTarget) return;
    resolvedTarget.removeEventListener("online", handleOnline);
    resolvedTarget.removeEventListener("offline", handleOffline);
    attached = false;
  };

  return {
    getStatus,
    subscribe(listener) {
      listeners.add(listener);
      attach();
      listener(getStatus());
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detach();
      };
    },
  };
}

/** Adapter over a native plugin-shaped Network object. */
export function createCapacitorNetworkAdapter(
  plugin: CapacitorNetworkPluginLike,
  initialStatus: NetworkStatus = { online: true, connectionType: "unknown" },
): NetworkAdapter {
  let status = { ...initialStatus };
  const listeners = new Set<(next: NetworkStatus) => void>();

  const emit = () => {
    for (const listener of [...listeners]) listener({ ...status });
  };

  void Promise.resolve()
    .then(() => plugin.getStatus())
    .then((next) => {
      if (!next) return;
      status = toStatus(next);
      emit();
    })
    .catch(() => {
      /* keep the last known status if the native call fails */
    });

  return {
    getStatus() {
      return { ...status };
    },
    subscribe(listener) {
      listeners.add(listener);
      listener({ ...status });
      let removed = false;
      let handle:
        | Promise<{ remove(): Promise<void> | void }>
        | { remove(): Promise<void> | void }
        | null = null;
      try {
        handle = plugin.addListener("networkStatusChange", (next) => {
          if (!next) return;
          status = toStatus(next);
          emit();
        });
      } catch {
        handle = null;
      }
      return () => {
        if (removed) return;
        removed = true;
        listeners.delete(listener);
        removePluginListener(handle);
      };
    },
  };
}

export function detectCapacitorNetworkPlugin(
  scope: { Capacitor?: { Plugins?: { Network?: CapacitorNetworkPluginLike } } } | undefined =
    typeof globalThis !== "undefined"
      ? (globalThis as { Capacitor?: { Plugins?: { Network?: CapacitorNetworkPluginLike } } })
      : undefined,
): CapacitorNetworkPluginLike | null {
  const plugin = scope?.Capacitor?.Plugins?.Network;
  return plugin && typeof plugin.getStatus === "function" ? plugin : null;
}

/**
 * Build the network adapter for the current environment. Pass `plugin` to
 * force a native adapter; otherwise a detected plugin is used, then the
 * navigator/online-event fallback.
 */
export function createNetworkAdapter(options: NetworkAdapterOptions = {}): NetworkAdapter {
  const plugin =
    options.plugin !== undefined
      ? options.plugin
      : detectCapacitorNetworkPlugin(options.target ?? undefined);
  if (plugin) {
    return createCapacitorNetworkAdapter(plugin, options.initialStatus);
  }
  return createNavigatorNetworkAdapter(options.target);
}

/** Deterministic in-memory adapter for tests and offline simulations. */
export interface ManualNetworkAdapter extends NetworkAdapter {
  setStatus(status: Partial<NetworkStatus>): void;
}

export function createManualNetworkAdapter(
  initial: NetworkStatus = { online: true, connectionType: "unknown" },
): ManualNetworkAdapter {
  let status: NetworkStatus = { ...initial };
  const listeners = new Set<(next: NetworkStatus) => void>();
  return {
    getStatus() {
      return { ...status };
    },
    subscribe(listener) {
      listeners.add(listener);
      listener({ ...status });
      return () => {
        listeners.delete(listener);
      };
    },
    setStatus(patch) {
      status = { ...status, ...patch };
      if (!status.online) status.connectionType = patch.connectionType ?? "none";
      const snapshot = { ...status };
      for (const listener of [...listeners]) listener(snapshot);
    },
  };
}
