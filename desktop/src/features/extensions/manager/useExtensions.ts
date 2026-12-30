/**
 * Installed-extension state for the Extensions page. Load and mutation errors
 * are separate: a host-unavailable description is never a failure, and a
 * failed mutation must not discard the last authoritative installed snapshot.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { parseExtensionManifest, type ExtensionManifest } from "./extensionManifest";
import type { InstalledExtension, ExtensionRegistryClient } from "./extensionRegistry";

interface ExtensionsState {
  extensions: InstalledExtension[];
  loading: boolean;
  operation: string | null;
  error: string | null;
}

interface FailedOperation {
  retry: () => Promise<boolean>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useExtensions(client: ExtensionRegistryClient) {
  const unavailableReason = client.availability.available === false ? client.availability.reason : null;
  const [state, setState] = useState<ExtensionsState>({
    extensions: [],
    loading: unavailableReason === null,
    error: null,
    operation: null,
  });
  const generation = useRef(0);
  const failedOperation = useRef<FailedOperation | null>(null);

  const replace = useCallback((extensions: InstalledExtension[]) => {
    failedOperation.current = null;
    setState({ extensions, loading: false, error: null, operation: null });
  }, []);

  const refresh = useCallback(async () => {
    if (unavailableReason !== null) {
      setState({ extensions: [], loading: false, error: null, operation: null });
      return;
    }
    const request = ++generation.current;
    failedOperation.current = null;
    // Keep a list failure visible while its own retry is pending. A manual
    // Reload supersedes a mutation error rather than reviving its old consent.
    setState((current) => ({
      ...current,
      loading: true,
      error: current.operation === null ? current.error : null,
      operation: null,
    }));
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
    return () => { generation.current += 1; };
  }, [refresh]);

  const apply = useCallback(async (
    failureLabel: string,
    operation: () => Promise<{ extensions: InstalledExtension[] }>,
    retry: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (unavailableReason !== null) {
      failedOperation.current = null;
      setState((current) => ({
        ...current,
        loading: false,
        operation: unavailableReason,
        error: null,
      }));
      return false;
    }
    const request = ++generation.current;
    // The failed closure remains available so the retry button stays rendered
    // (and disabled) with its original arguments throughout the request.
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const snapshot = await operation();
      if (generation.current !== request) return false;
      replace(snapshot.extensions);
      return true;
    } catch (error: unknown) {
      if (generation.current !== request) return false;
      // A transport failure is not a permission denial. Retry only the exact
      // failed operation; cached rows and their original consent remain intact.
      failedOperation.current = { retry };
      setState((current) => ({
        ...current,
        loading: false,
        error: null,
        operation: `${failureLabel}: ${message(error)}`,
      }));
      return false;
    }
  }, [replace, unavailableReason]);

  const installFromManifest = useCallback(async (text: string): Promise<boolean> => {
    let manifest: ExtensionManifest;
    try {
      manifest = parseExtensionManifest(text);
    } catch (error: unknown) {
      // A local validation failure supersedes the previous operation. Never
      // leave a button that retries an unrelated enable with its old consent.
      failedOperation.current = null;
      setState((current) => ({ ...current, operation: message(error), error: null }));
      return false;
    }
    const retry = () => installFromManifest(text);
    return apply(`Install of “${manifest.name}” failed`, () => client.installFromManifest(manifest), retry);
  }, [apply, client]);

  const installFromPackage = useCallback(async (path: string): Promise<boolean> => {
    const retry = () => installFromPackage(path);
    return apply("Install failed", () => client.installFromPackage(path), retry);
  }, [apply, client]);

  const setEnabled = useCallback(async (extension: InstalledExtension, enabled: boolean): Promise<boolean> => {
    const retry = () => setEnabled(extension, enabled);
    const acknowledged = enabled ? extension.capabilities : [];
    return apply(
      `${enabled ? "Enabling" : "Disabling"} “${extension.name}” failed`,
      () => client.setEnabled(extension.id, enabled, acknowledged),
      retry,
    );
  }, [apply, client]);

  const update = useCallback(async (extension: InstalledExtension): Promise<boolean> => {
    const retry = () => update(extension);
    return apply(`Update of “${extension.name}” failed`, () => client.update(extension.id), retry);
  }, [apply, client]);

  const remove = useCallback(async (extension: InstalledExtension): Promise<boolean> => {
    const retry = () => remove(extension);
    return apply(`Removing “${extension.name}” failed`, () => client.remove(extension.id), retry);
  }, [apply, client]);

  const retryOperation = useCallback(async () => {
    const failed = failedOperation.current;
    if (!failed?.retry || !state.operation) return false;
    return failed.retry();
  }, [state.operation]);

  const clearOperation = useCallback(() => {
    failedOperation.current = null;
    setState((current) => current.operation ? { ...current, operation: null } : current);
  }, []);

  return {
    ...state,
    unavailableReason,
    canRetryOperation: Boolean(failedOperation.current?.retry) && state.operation !== null,
    refresh,
    retryOperation,
    clearOperation,
    installFromManifest,
    installFromPackage,
    setEnabled,
    update,
    remove,
  };
}
