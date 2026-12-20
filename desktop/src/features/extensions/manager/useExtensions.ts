/**
 * Installed-extension state for the Extensions page.
 *
 * The hook owns loading and mutation state over one injected client. It does
 * not parse package paths, read files or enable anything implicitly: installs
 * and enable/disable are calls the user triggers from the page, and every
 * failure lands in `error` instead of an empty list.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  parseExtensionManifest,
  type ExtensionManifest,
} from "./extensionManifest";
import type {
  ExtensionRegistryClient,
  InstalledExtension,
} from "./extensionRegistry";

interface ExtensionsState {
  extensions: InstalledExtension[];
  loading: boolean;
  error: string | null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useExtensions(client: ExtensionRegistryClient) {
  const unavailableReason =
    client.availability.available === false ? client.availability.reason : null;
  const [state, setState] = useState<ExtensionsState>({
    extensions: [],
    loading: unavailableReason === null,
    error: null,
  });
  const generation = useRef(0);

  const replace = useCallback((extensions: InstalledExtension[]) => {
    setState({ extensions, loading: false, error: null });
  }, []);

  const refresh = useCallback(async () => {
    if (unavailableReason !== null) {
      setState({ extensions: [], loading: false, error: null });
      return;
    }
    const request = ++generation.current;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const snapshot = await client.list();
      if (generation.current !== request) return;
      replace(snapshot.extensions);
    } catch (error: unknown) {
      if (generation.current !== request) return;
      setState((current) => ({
        ...current,
        loading: false,
        error: `Could not read installed extensions: ${message(error)}`,
      }));
    }
  }, [client, replace, unavailableReason]);

  useEffect(() => {
    void refresh();
    return () => {
      generation.current += 1;
    };
  }, [refresh]);

  const apply = useCallback(
    async (
      failureLabel: string,
      operation: () => Promise<{ extensions: InstalledExtension[] }>,
    ): Promise<boolean> => {
      if (unavailableReason !== null) {
        setState((current) => ({ ...current, loading: false, error: unavailableReason }));
        return false;
      }
      const request = ++generation.current;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const snapshot = await operation();
        if (generation.current !== request) return false;
        replace(snapshot.extensions);
        return true;
      } catch (error: unknown) {
        if (generation.current !== request) return false;
        setState((current) => ({
          ...current,
          loading: false,
          error: `${failureLabel}: ${message(error)}`,
        }));
        return false;
      }
    },
    [replace, unavailableReason],
  );

  const installFromManifest = useCallback(
    async (text: string): Promise<boolean> => {
      let manifest: ExtensionManifest;
      try {
        manifest = parseExtensionManifest(text);
      } catch (error: unknown) {
        setState((current) => ({ ...current, error: message(error) }));
        return false;
      }
      return apply(`Install of “${manifest.name}” failed`, () =>
        client.installFromManifest(manifest),
      );
    },
    [apply, client],
  );

  const installFromPackage = useCallback(
    (path: string) =>
      apply("Install failed", () => client.installFromPackage(path)),
    [apply, client],
  );

  const setEnabled = useCallback(
    (extension: InstalledExtension, enabled: boolean) => {
      const failureLabel = enabled
        ? `Enabling “${extension.name}” failed`
        : `Disabling “${extension.name}” failed`;
      // Enabling carries the capabilities the prompt displayed, so the host
      // can refuse a manifest that changed since the user consented.
      const acknowledged = enabled ? extension.capabilities : [];
      return apply(failureLabel, () =>
        client.setEnabled(extension.id, enabled, acknowledged),
      );
    },
    [apply, client],
  );

  const update = useCallback(
    (extension: InstalledExtension) =>
      apply(`Update of “${extension.name}” failed`, () => client.update(extension.id)),
    [apply, client],
  );

  const remove = useCallback(
    (extension: InstalledExtension) =>
      apply(`Removing “${extension.name}” failed`, () => client.remove(extension.id)),
    [apply, client],
  );

  return {
    ...state,
    unavailableReason,
    refresh,
    installFromManifest,
    installFromPackage,
    setEnabled,
    update,
    remove,
  };
}
