/**
 * State machine behind editor LSP navigation (F12 / Shift+F12 / symbols).
 * Split from the Files panel so the panel stays a view: this hook owns the
 * abortable requests, the references panel data, symbol picker visibility and
 * the pending reveal target sent back to the editor.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  basenameOf,
  formatLocationSuffix,
  workspacePathFromUri,
} from "./locations";
import type { LspLocationItem } from "./LspResultsPanel";
import {
  errorMessage,
  isLspCancelledError,
  type Location,
  type LspSymbol,
  type Position,
} from "./protocol";
import type { LspWorkbenchController } from "./useLspWorkbench";
import type { LspRevealTarget } from "../workbench/LocalMonacoEditor";

export interface LspLocationPanelState {
  loading: boolean;
  error: string | null;
  items: LspLocationItem[];
}

export interface UseLspNavigationOptions {
  lsp: LspWorkbenchController;
  workspaceRoot: string | null;
  activeFilePath: string | null;
  openFile(path: string): Promise<void>;
}

export interface LspNavigationController {
  references: LspLocationPanelState | null;
  symbolsOpen: boolean;
  definitionEmpty: boolean;
  definitionError: string | null;
  revealTarget: LspRevealTarget | null;
  goToDefinition(position: Position): Promise<void>;
  findReferences(position: Position): Promise<void>;
  closeReferences(): void;
  openSymbols(): void;
  closeSymbols(): void;
  selectReference(item: LspLocationItem): void;
  selectSymbol(symbol: LspSymbol): void;
  loadDocumentSymbols(): Promise<LspSymbol[]>;
  loadWorkspaceSymbols(query: string): Promise<LspSymbol[]>;
}

export function useLspNavigation({
  lsp,
  workspaceRoot,
  activeFilePath,
  openFile,
}: UseLspNavigationOptions): LspNavigationController {
  const [references, setReferences] =
    useState<LspLocationPanelState | null>(null);
  const [symbolsOpen, setSymbolsOpen] = useState(false);
  const [definitionEmpty, setDefinitionEmpty] = useState(false);
  const [definitionError, setDefinitionError] = useState<string | null>(null);
  const [revealTarget, setRevealTarget] = useState<LspRevealTarget | null>(
    null,
  );
  const revealSeqRef = useRef(0);
  const pendingRevealPathRef = useRef<string | null>(null);
  const definitionAbortRef = useRef<AbortController | null>(null);
  const referencesAbortRef = useRef<AbortController | null>(null);
  const symbolsAbortRef = useRef<AbortController | null>(null);

  // A new file resets navigation chrome; stale panels would point elsewhere.
  useEffect(() => {
    definitionAbortRef.current?.abort();
    referencesAbortRef.current?.abort();
    symbolsAbortRef.current?.abort();
    definitionAbortRef.current = null;
    referencesAbortRef.current = null;
    symbolsAbortRef.current = null;
    setReferences(null);
    setSymbolsOpen(false);
    setDefinitionEmpty(false);
    setDefinitionError(null);
    setRevealTarget((current) => {
      const keep =
        current !== null &&
        (current.path === activeFilePath ||
          pendingRevealPathRef.current === activeFilePath);
      pendingRevealPathRef.current = null;
      return keep ? current : null;
    });
  }, [activeFilePath]);

  useEffect(
    () => () => {
      definitionAbortRef.current?.abort();
      referencesAbortRef.current?.abort();
      symbolsAbortRef.current?.abort();
    },
    [],
  );

  const openLocation = useCallback(
    async (location: Location) => {
      const path = workspacePathFromUri(location.uri, workspaceRoot ?? "");
      if (path === "") return;
      if (activeFilePath !== path) {
        pendingRevealPathRef.current = path;
        try {
          await openFile(path);
        } catch (error) {
          pendingRevealPathRef.current = null;
          throw error;
        }
      }
      revealSeqRef.current += 1;
      setRevealTarget({
        path,
        range: location.range,
        seq: revealSeqRef.current,
      });
    },
    [activeFilePath, openFile, workspaceRoot],
  );

  const goToDefinition = useCallback(
    async (position: Position) => {
      referencesAbortRef.current?.abort();
      setReferences(null);
      definitionAbortRef.current?.abort();
      const controller = new AbortController();
      definitionAbortRef.current = controller;
      setDefinitionEmpty(false);
      setDefinitionError(null);
      try {
        const locations = await lsp.definition(position, controller.signal);
        if (controller.signal.aborted) return;
        if (locations.length === 0) {
          setDefinitionEmpty(true);
          return;
        }
        await openLocation(locations[0] as Location);
      } catch (error) {
        if (isLspCancelledError(error) || controller.signal.aborted) return;
        setDefinitionError(errorMessage(error));
      } finally {
        if (definitionAbortRef.current === controller) {
          definitionAbortRef.current = null;
        }
      }
    },
    [lsp, openLocation],
  );

  const findReferences = useCallback(
    async (position: Position) => {
      definitionAbortRef.current?.abort();
      referencesAbortRef.current?.abort();
      const controller = new AbortController();
      referencesAbortRef.current = controller;
      setDefinitionEmpty(false);
      setDefinitionError(null);
      setReferences({ loading: true, error: null, items: [] });
      try {
        const locations = await lsp.references(position, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setReferences({
          loading: false,
          error: null,
          items: locations.map((location): LspLocationItem => {
            const path = workspacePathFromUri(
              location.uri,
              workspaceRoot ?? "",
            );
            const suffix = formatLocationSuffix(location.range);
            return {
              path,
              range: location.range,
              label: `${basenameOf(path)}:${suffix}`,
            };
          }),
        });
      } catch (error) {
        if (isLspCancelledError(error) || controller.signal.aborted) return;
        setReferences({
          loading: false,
          error: errorMessage(error),
          items: [],
        });
      } finally {
        if (referencesAbortRef.current === controller) {
          referencesAbortRef.current = null;
        }
      }
    },
    [lsp, workspaceRoot],
  );

  const closeReferences = useCallback(() => {
    referencesAbortRef.current?.abort();
    referencesAbortRef.current = null;
    setReferences(null);
  }, []);

  const closeSymbols = useCallback(() => {
    symbolsAbortRef.current?.abort();
    symbolsAbortRef.current = null;
    setSymbolsOpen(false);
  }, []);

  const openSymbols = useCallback(() => {
    setDefinitionEmpty(false);
    setDefinitionError(null);
    setSymbolsOpen(true);
  }, []);

  const selectReference = useCallback(
    (item: LspLocationItem) => {
      closeReferences();
      void openLocation({ uri: item.path, range: item.range }).catch(
        (error: unknown) => setDefinitionError(errorMessage(error)),
      );
    },
    [closeReferences, openLocation],
  );

  const selectSymbol = useCallback(
    (symbol: LspSymbol) => {
      closeSymbols();
      void openLocation({
        uri: symbol.uri,
        range: symbol.selectionRange,
      }).catch((error: unknown) => setDefinitionError(errorMessage(error)));
    },
    [closeSymbols, openLocation],
  );

  const loadDocumentSymbols = useCallback(async () => {
    symbolsAbortRef.current?.abort();
    const controller = new AbortController();
    symbolsAbortRef.current = controller;
    try {
      return await lsp.documentSymbols(controller.signal);
    } catch (error) {
      if (isLspCancelledError(error)) return [];
      throw error;
    } finally {
      if (symbolsAbortRef.current === controller) {
        symbolsAbortRef.current = null;
      }
    }
  }, [lsp]);

  const loadWorkspaceSymbols = useCallback(
    async (query: string) => {
      symbolsAbortRef.current?.abort();
      const controller = new AbortController();
      symbolsAbortRef.current = controller;
      try {
        return await lsp.workspaceSymbols(query, controller.signal);
      } catch (error) {
        if (isLspCancelledError(error)) return [];
        throw error;
      } finally {
        if (symbolsAbortRef.current === controller) {
          symbolsAbortRef.current = null;
        }
      }
    },
    [lsp],
  );

  return {
    references,
    symbolsOpen,
    definitionEmpty,
    definitionError,
    revealTarget,
    goToDefinition,
    findReferences,
    closeReferences,
    openSymbols,
    closeSymbols,
    selectReference,
    selectSymbol,
    loadDocumentSymbols,
    loadWorkspaceSymbols,
  };
}
