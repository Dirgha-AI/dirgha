/**
 * The Desktop resolver for the native extension host.
 *
 * The web build has no Tauri internals, so the resolver returns the
 * unavailable client and the page explains why. On a desktop host the bridge
 * forwards to the `extension_registry` command, which owns installation,
 * loading and activation; this module never touches a manifest's entry file.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  resolveExtensionRegistry,
  type ExtensionBridge,
  type ExtensionRegistryClient,
} from "./extensionRegistry";

export function hasNativeExtensionHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** The Tauri-backed bridge, or null when this window is not a desktop host. */
export function tauriExtensionBridge(): ExtensionBridge | null {
  if (!hasNativeExtensionHost()) return null;
  return {
    invoke: async (command, args) => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke(command, args);
    },
  };
}

/** The client the Extensions page uses unless a test injects another. */
export function desktopExtensionRegistry(): ExtensionRegistryClient {
  const bridge = tauriExtensionBridge();
  return resolveExtensionRegistry(bridge ? { bridge } : {});
}
