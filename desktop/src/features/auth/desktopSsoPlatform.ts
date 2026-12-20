/**
 * The desktop `SsoPlatform` (DESK-28) over the native Tauri bridge.
 *
 * A webview cannot open the system browser or bind a port, so the sign-in
 * flow's `SsoPlatform` is wired to two native commands here —
 * `sso_open_external` and `sso_listen` / `sso_wait` / `sso_cancel` (see
 * `desktop/src-tauri/src/sso.rs`). The OS keystore-backed session vault is
 * separate remaining work: this adapter keeps the in-memory vault, which the
 * UI already labels "not persisted".
 *
 * Fail closed: with no Tauri host, `resolveSsoPlatform()` returns the
 * unconfigured platform (`createUnconfiguredPlatform`) so sign-in refuses
 * with `loopback_unavailable` / `platform_unavailable` instead of hanging.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { SsoError } from "./errors";
import {
  DEFAULT_LOOPBACK_TIMEOUT_MS,
  createUnconfiguredPlatform,
  type LoopbackListener,
  type SsoPlatform,
} from "./ports";
import { createMemoryVault, type SessionVault } from "./session";

/** `(command, args) => invoke(command, args)` from `@tauri-apps/api/core`. */
export type SsoInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export function hasTauriHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

interface SsoListenerInfo {
  handle: number;
  redirectUri: string;
}

/** Map a native `BridgeError` (`{ code, message }`) to the SSO vocabulary. */
export function toSsoError(
  cause: unknown,
  fallback: "loopback_unavailable" | "platform_unavailable",
): SsoError {
  const code =
    typeof cause === "object" && cause !== null
      ? (cause as { code?: unknown }).code
      : undefined;
  const message =
    typeof cause === "object" && cause !== null
      ? (cause as { message?: unknown }).message
      : undefined;
  const detail = typeof message === "string" ? message : undefined;
  switch (code) {
    case "SSO_LOOPBACK_TIMEOUT":
      return new SsoError("loopback_timeout", detail);
    case "SSO_CANCELLED":
      return new SsoError("cancelled", detail);
    case "SSO_LOOPBACK_UNAVAILABLE":
    case "SSO_ALREADY_LISTENING":
    case "SSO_NO_LISTENER":
      return new SsoError("loopback_unavailable", detail);
    case "SSO_URL_SCHEME_REFUSED":
    case "SSO_OPEN_FAILED":
      return new SsoError("platform_unavailable", detail);
    default:
      return cause instanceof SsoError
        ? cause
        : new SsoError(fallback, detail, cause);
  }
}

/** The platform used when a desktop host answers the native commands. */
export function createSsoPlatform(
  invoke: SsoInvoke,
  vault: SessionVault = createMemoryVault(),
): SsoPlatform {
  return {
    name: "desktop",
    vault,
    async openExternal(url: string) {
      try {
        await invoke("sso_open_external", { url });
      } catch (cause) {
        throw toSsoError(cause, "platform_unavailable");
      }
    },
    async listen(): Promise<LoopbackListener> {
      let info: SsoListenerInfo;
      try {
        info = (await invoke("sso_listen", {
          timeoutMs: DEFAULT_LOOPBACK_TIMEOUT_MS,
        })) as SsoListenerInfo;
      } catch (cause) {
        throw toSsoError(cause, "loopback_unavailable");
      }
      const handle = info.handle;
      const cancel = (reason?: SsoError): void => {
        void invoke("sso_cancel", { handle }).catch(() => undefined);
      };
      return {
        redirectUri: info.redirectUri,
        async next() {
          try {
            const url = await invoke("sso_wait", {
              handle,
              timeoutMs: DEFAULT_LOOPBACK_TIMEOUT_MS,
            });
            return { url: url as string };
          } catch (cause) {
            throw toSsoError(cause, "loopback_unavailable");
          }
        },
        cancel,
        async close() {
          cancel();
        },
      };
    },
  };
}

/**
 * Resolve the platform for this build. A document without `__TAURI_INTERNALS__`
 * gets the fail-closed default; a desktop host gets the Tauri-backed platform.
 */
export function resolveSsoPlatform(
  vault: SessionVault = createMemoryVault(),
): SsoPlatform {
  if (!hasTauriHost()) return createUnconfiguredPlatform(vault);
  const invoke: SsoInvoke = async (command, args) => {
    // Dynamic import: the web bundle still loads this module, and the Tauri
    // API is only touched on a desktop host.
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    return tauriInvoke(command, args);
  };
  return createSsoPlatform(invoke, vault);
}