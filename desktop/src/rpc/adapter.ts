/**
 * One selection path for the two transports behind the shared typed client.
 *
 * The desktop app speaks the same JSON-RPC surface from either host:
 * native IPC (Tauri `rpc_request`, relayed to the app server over stdio by
 * `src-tauri/src/sidecar.rs`) or browser HTTP/WebSocket
 * (`browserRuntime.ts`). `createClientRuntime` is the single place that
 * maps a host kind to its transport; host-specific behaviour is named in
 * HOST_CAPABILITY_MATRIX and never changes the meaning of a shared
 * operation. Absent optional methods (see contracts.ts) mean "not
 * available on this host"; methods that exist must either do the real
 * work or throw a typed error from errors.ts — never a fake success and
 * never a silent switch to the other host.
 */

import type { BrowserOptions } from "./browserRuntime";
import { BrowserRuntime } from "./browserRuntime";
import { tauriRuntime } from "./tauriRuntime";
import type { ClientRuntime } from "./contracts";

export type HostKind = "desktop" | "browser";

export interface HostDescriptor {
  kind: HostKind;
  nativeOpen: boolean;
  updates: boolean;
}

/** The host descriptor each adapter reports as `runtime.host`. */
export const HOST_DESCRIPTORS: Record<HostKind, HostDescriptor> = {
  desktop: { kind: "desktop", nativeOpen: true, updates: true },
  browser: { kind: "browser", nativeOpen: false, updates: false },
};

export type CapabilityName =
  | "status"
  | "restart"
  | "serviceStatus"
  | "stopService"
  | "pickDirectory"
  | "pickFile"
  | "pickContextFiles"
  | "downloadFile"
  | "exportDiagnostics"
  | "openPath"
  | "checkForUpdate"
  | "installUpdate"
  | "onNotification"
  | "onStatus"
  | "onLog";

export type CapabilitySupport = "supported" | "adapted" | "unsupported";

/**
 * Per-host capability matrix for the non-RPC members of ClientRuntime.
 * `supported`: does the same thing on both hosts. `adapted`: the host
 * equivalent (file pickers become server-side pickers/uploads, restart
 * becomes a reconnect). `unsupported`: genuinely unavailable — the
 * method is absent, or present and throws a typed error.
 */
export const HOST_CAPABILITY_MATRIX: Record<
  HostKind,
  Record<CapabilityName, CapabilitySupport>
> = {
  desktop: {
    status: "supported",
    restart: "supported",
    serviceStatus: "supported",
    stopService: "supported",
    pickDirectory: "supported",
    pickFile: "supported",
    pickContextFiles: "supported",
    downloadFile: "unsupported",
    exportDiagnostics: "supported",
    openPath: "supported",
    checkForUpdate: "supported",
    installUpdate: "supported",
    onNotification: "supported",
    onStatus: "supported",
    onLog: "supported",
  },
  browser: {
    status: "supported",
    restart: "adapted",
    serviceStatus: "unsupported",
    stopService: "unsupported",
    pickDirectory: "adapted",
    pickFile: "adapted",
    pickContextFiles: "adapted",
    downloadFile: "supported",
    exportDiagnostics: "adapted",
    openPath: "adapted",
    checkForUpdate: "unsupported",
    installUpdate: "unsupported",
    onNotification: "supported",
    onStatus: "supported",
    onLog: "unsupported",
  },
};

/**
 * Detect the host from the runtime environment: a Tauri webview exposes
 * the internals object, a plain browser does not. Entry points may pass
 * the kind explicitly to createClientRuntime instead.
 */
export function detectHostKind(): HostKind {
  const tauri = (globalThis as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
  return tauri !== undefined ? "desktop" : "browser";
}

/** Build the typed client for the given host transport. */
export function createClientRuntime(
  kind: "desktop",
  browserOptions?: undefined,
): ClientRuntime;
export function createClientRuntime(
  kind: "browser",
  browserOptions: BrowserOptions,
): BrowserRuntime;
export function createClientRuntime(
  kind: HostKind,
  browserOptions?: BrowserOptions,
): ClientRuntime {
  if (kind === "desktop") return tauriRuntime;
  if (!browserOptions) {
    throw new Error(
      "Creating a browser client requires browser options (chooseDirectory).",
    );
  }
  return new BrowserRuntime(browserOptions);
}
