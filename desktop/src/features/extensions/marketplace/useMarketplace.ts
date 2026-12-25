/**
 * Catalog and install state for the marketplace panel.
 *
 * The hook owns loading, selection, detail and install state over one injected
 * marketplace client and one extension registry. It never installs on mount,
 * never invents an entry and keeps a read failure in `error` instead of
 * rendering an empty catalog.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { ExtensionRegistryClient } from "../manager/extensionRegistry";
import { installCatalogEntry } from "./installCatalogEntry";
import type { MarketplaceClient } from "./marketplaceClient";
import type {
  MarketplaceCatalogDetail,
  MarketplaceCatalogEntry,
} from "./marketplaceCatalog";

export interface MarketplaceInstallMessage {
  tone: "ok" | "error" | "info";
  text: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useMarketplace(
  client: MarketplaceClient,
  registry: ExtensionRegistryClient,
) {
  const unavailableReason =
    client.availability.available === false ? client.availability.reason : null;
  const [entries, setEntries] = useState<MarketplaceCatalogEntry[]>([]);
  const [loading, setLoading] = useState(unavailableReason === null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MarketplaceCatalogDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installMessage, setInstallMessage] =
    useState<MarketplaceInstallMessage | null>(null);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);

  const refresh = useCallback(async () => {
    if (unavailableReason !== null) {
      setEntries([]);
      setLoading(false);
      setError(null);
      return;
    }
    const request = ++listGeneration.current;
    setLoading(true);
    try {
      const catalog = await client.list();
      if (listGeneration.current !== request) return;
      setEntries(catalog);
      setError(null);
    } catch (cause: unknown) {
      if (listGeneration.current !== request) return;
      // A failed refresh never discards an already authoritative snapshot.
      setError(`Could not read the marketplace catalog: ${message(cause)}`);
    } finally {
      if (listGeneration.current === request) setLoading(false);
    }
  }, [client, unavailableReason]);

  useEffect(() => {
    void refresh();
    return () => {
      listGeneration.current += 1;
      detailGeneration.current += 1;
    };
  }, [refresh]);

  const select = useCallback(
    async (id: string) => {
      const changed = selectedId !== id;
      setSelectedId(id);
      if (changed) {
        setDetail(null);
        setDetailError(null);
        setInstallMessage(null);
      }
      // Bump even when unavailable so a late answer for the previous
      // selection cannot land on the new one.
      const request = ++detailGeneration.current;
      if (unavailableReason !== null) {
        setDetailLoading(false);
        return;
      }
      setDetailLoading(true);
      try {
        const loaded = await client.detail(id);
        if (detailGeneration.current !== request) return;
        setDetail(loaded);
        setDetailError(null);
      } catch (cause: unknown) {
        if (detailGeneration.current !== request) return;
        setDetailError(`Could not open “${id}”: ${message(cause)}`);
      } finally {
        if (detailGeneration.current === request) setDetailLoading(false);
      }
    },
    [client, selectedId, unavailableReason],
  );

  const install = useCallback(async () => {
    if (!detail || installing) return;
    const entry = detail;
    const request = detailGeneration.current;
    setInstalling(true);
    const result = await installCatalogEntry(registry, entry);
    setInstalling(false);
    // An old outcome must not describe or retry the newly selected extension.
    if (detailGeneration.current !== request) return;
    if (result.status === "installed") {
      setInstallMessage({
        tone: "ok",
        text: `${entry.name} ${result.manifest.version} was installed disabled. Review its capabilities and enable it from Extensions.`,
      });
    } else if (result.status === "unavailable") {
      setInstallMessage({ tone: "info", text: result.reason });
    } else {
      setInstallMessage({ tone: "error", text: result.message });
    }
  }, [detail, installing, registry]);

  return {
    entries,
    loading,
    error,
    unavailableReason,
    selectedId,
    detail,
    detailLoading,
    detailError,
    installing,
    installMessage,
    refresh,
    select,
    install,
  };
}
