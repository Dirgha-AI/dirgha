/**
 * React binding for the desktop editor's LSP client.
 *
 * Owns one server manager + workspace facade for the lifetime of the active
 * workspace, keeps the open file in sync (didOpen/didChange/didClose) and
 * exposes the four navigation requests. Requests are serialized behind the
 * document sync queue so a definition lookup never races a didChange.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { LspClient } from "./client";
import {
  LspUnavailableError,
  type Location,
  type LspSymbol,
  type Position,
} from "./protocol";
import type { ProcessAdapter } from "./processAdapter";
import {
  createDefaultLspRegistry,
  type LspServerRegistry,
} from "./registry";
import {
  LspServerManager,
  type LspScheduler,
  type LspServerState,
} from "./serverManager";
import { LspWorkspace } from "./workspace";

export interface LspDocumentInput {
  path: string;
  languageId: string;
  text: string;
}

export interface UseLspWorkbenchOptions {
  workspaceRoot: string | null;
  adapter: ProcessAdapter;
  registry?: LspServerRegistry;
  scheduler?: LspScheduler;
  requestTimeoutMs?: number;
  maxRestarts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  document: LspDocumentInput | null;
}

export interface LspWorkbenchController {
  state: LspServerState;
  definition(position: Position, signal?: AbortSignal): Promise<Location[]>;
  references(
    position: Position,
    options?: { includeDeclaration?: boolean; signal?: AbortSignal },
  ): Promise<Location[]>;
  documentSymbols(signal?: AbortSignal): Promise<LspSymbol[]>;
  workspaceSymbols(query: string, signal?: AbortSignal): Promise<LspSymbol[]>;
}

const idleState: LspServerState = {
  status: "idle",
  languageId: null,
  reason: null,
  restarts: 0,
  capabilities: null,
};

export function useLspWorkbench(
  options: UseLspWorkbenchOptions,
): LspWorkbenchController {
  const {
    workspaceRoot,
    adapter,
    registry,
    scheduler,
    requestTimeoutMs,
    maxRestarts,
    backoffMs,
    maxBackoffMs,
    document,
  } = options;
  const effectiveRegistry = useMemo(
    () => registry ?? createDefaultLspRegistry(),
    [registry],
  );
  const manager = useMemo(
    () =>
      new LspServerManager({
        registry: effectiveRegistry,
        adapter,
        workspaceRoot: workspaceRoot ?? "",
        scheduler,
        requestTimeoutMs,
        maxRestarts,
        backoffMs,
        maxBackoffMs,
      }),
    [
      adapter,
      backoffMs,
      effectiveRegistry,
      maxBackoffMs,
      maxRestarts,
      requestTimeoutMs,
      scheduler,
      workspaceRoot,
    ],
  );
  const workspace = useMemo(() => new LspWorkspace(manager), [manager]);
  const [managerState, setManagerState] = useState<LspServerState>(() =>
    manager.getState(),
  );

  useEffect(() => {
    setManagerState(manager.getState());
    const unsubscribe = manager.subscribe(setManagerState);
    return () => {
      unsubscribe();
    };
  }, [manager]);

  const documentRef = useRef(document);
  documentRef.current = document;
  const previousRef = useRef<{ path: string; languageId: string } | null>(null);
  const syncQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    return () => {
      const previous = previousRef.current;
      if (previous) workspace.closeDocument(previous.path);
      void workspace.dispose().catch(() => undefined);
    };
  }, [workspace]);

  const docPath = document?.path ?? null;
  const docLanguageId = document?.languageId ?? null;
  const docText = document?.text ?? null;

  useEffect(() => {
    const previous = previousRef.current;
    if (
      previous &&
      (docPath === null ||
        previous.path !== docPath ||
        previous.languageId !== docLanguageId)
    ) {
      workspace.closeDocument(previous.path);
    }
    previousRef.current =
      docPath !== null && docLanguageId !== null
        ? { path: docPath, languageId: docLanguageId }
        : null;
    if (docPath === null || docLanguageId === null || docText === null) return;
    if (!workspaceRoot || !manager.availability(docLanguageId).configured) {
      return;
    }
    const snapshot = { path: docPath, languageId: docLanguageId, text: docText };
    syncQueueRef.current = syncQueueRef.current.then(async () => {
      const current = documentRef.current;
      if (
        !current ||
        current.path !== snapshot.path ||
        current.languageId !== snapshot.languageId
      ) {
        return;
      }
      try {
        await workspace.syncDocument(
          snapshot.path,
          snapshot.languageId,
          current.text,
        );
      } catch {
        // The manager publishes the failure reason through its state.
      }
    });
  }, [docLanguageId, docPath, docText, manager, workspace, workspaceRoot]);

  const effectiveState = useMemo((): LspServerState => {
    if (!document) return idleState;
    const availability = manager.availability(document.languageId);
    if (!availability.configured) {
      return {
        status: "unavailable",
        languageId: document.languageId,
        reason: availability.reason,
        restarts: managerState.restarts,
        capabilities: null,
      };
    }
    if (
      managerState.languageId !== null &&
      managerState.languageId !== document.languageId
    ) {
      return {
        status: "idle",
        languageId: document.languageId,
        reason: null,
        restarts: 0,
        capabilities: null,
      };
    }
    return managerState;
  }, [document, manager, managerState]);

  const withClient = useCallback(
    async <T,>(
      action: (client: LspClient, doc: LspDocumentInput) => Promise<T>,
    ): Promise<T> => {
      const current = documentRef.current;
      if (!current) throw new LspUnavailableError("No file is open.");
      const availability = manager.availability(current.languageId);
      if (!availability.configured) {
        throw new LspUnavailableError(
          availability.reason ?? "LSP is unavailable.",
        );
      }
      await syncQueueRef.current;
      const client = await workspace.syncDocument(
        current.path,
        current.languageId,
        current.text,
      );
      return action(client, current);
    },
    [manager, workspace],
  );

  const definition = useCallback(
    (position: Position, signal?: AbortSignal) =>
      withClient((client, doc) => client.definition(doc.path, position, signal)),
    [withClient],
  );

  const references = useCallback(
    (
      position: Position,
      requestOptions: { includeDeclaration?: boolean; signal?: AbortSignal } = {},
    ) =>
      withClient((client, doc) =>
        client.references(doc.path, position, requestOptions),
      ),
    [withClient],
  );

  const documentSymbols = useCallback(
    (signal?: AbortSignal) =>
      withClient((client, doc) => client.documentSymbols(doc.path, signal)),
    [withClient],
  );

  const workspaceSymbols = useCallback(
    (query: string, signal?: AbortSignal) =>
      withClient((client) => client.workspaceSymbols(query, signal)),
    [withClient],
  );

  return {
    state: effectiveState,
    definition,
    references,
    documentSymbols,
    workspaceSymbols,
  };
}
