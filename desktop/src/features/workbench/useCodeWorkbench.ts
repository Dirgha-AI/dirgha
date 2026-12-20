import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  FileContent,
  FileDiff,
  FileEntry,
  GitStatus,
  MethodResults,
  TestCommand,
  Thread,
} from "../../generated/app-server";
import type { BridgeError, ClientRuntime } from "../../rpc/contracts";

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as BridgeError).message);
  }
  return error instanceof Error ? error.message : String(error);
}

export interface EditorTab {
  path: string;
  file: FileContent;
  draft: string;
}

export function isTabDirty(tab: EditorTab): boolean {
  return tab.draft !== tab.file.content;
}

interface CodeWorkbenchState {
  entries: FileEntry[];
  entriesTruncated: boolean;
  git: GitStatus | null;
  diffs: FileDiff[];
  tests: TestCommand[];
  lastTestRun: MethodResults["test/run"] | null;
  tabs: EditorTab[];
  activePath: string | null;
  loading: boolean;
  error: string | null;
  gitError: string | null;
  testError: string | null;
}

export interface CodeWorkbenchController extends CodeWorkbenchState {
  /** The active tab's file and draft, kept for single-editor consumers. */
  file: FileContent | null;
  draft: string;
  activeTab: EditorTab | null;
  refresh(): Promise<void>;
  openFile(path: string): Promise<void>;
  selectTab(path: string): void;
  closeTab(path: string): void;
  setDraft(value: string): void;
  revertDraft(): void;
  saveFile(): Promise<void>;
  runTest(turnId: string, commandId: string): Promise<void>;
  discardChange(file: FileDiff): Promise<void>;
  applyHunk(
    file: FileDiff,
    hunkIndex: number,
    action: "accept" | "reject",
  ): Promise<void>;
  readFileForContext(path: string): Promise<FileContent>;
  createWorktree(): Promise<void>;
  resolveWorktree(disposition: "keep" | "clean", force?: boolean): Promise<void>;
}

const initialState: CodeWorkbenchState = {
  entries: [],
  entriesTruncated: false,
  git: null,
  diffs: [],
  tests: [],
  lastTestRun: null,
  tabs: [],
  activePath: null,
  loading: false,
  error: null,
  gitError: null,
  testError: null,
};

export interface CodeWorkbenchOptions {
  /** A file to open once the Session is ready (window target hydration). */
  initialFile?: string | null;
  /** Called when the active editor file changes, including closing a tab. */
  onActiveFileChange?: (path: string | null) => void;
}

export function useCodeWorkbench(
  runtime: ClientRuntime,
  thread: Thread | null,
  options: CodeWorkbenchOptions = {},
): CodeWorkbenchController {
  const [state, setState] = useState(initialState);
  const threadId = thread?.id ?? null;
  const workspacePath = thread?.workspacePath ?? null;
  const activeThreadId = useRef<string | null>(threadId);
  const refreshGeneration = useRef(0);
  const workspaceGeneration = useRef(0);
  const openedInitialRef = useRef<string | null>(null);
  const onActiveFileChangeRef = useRef(options.onActiveFileChange);
  onActiveFileChangeRef.current = options.onActiveFileChange;
  activeThreadId.current = threadId;

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    if (!threadId) {
      setState(initialState);
      return;
    }
    setState((current) => ({
      ...current,
      loading: true,
      error: null,
      gitError: null,
      testError: null,
    }));
    const [files, git, diffs, tests] = await Promise.allSettled([
      runtime.request("file/list", { threadId, depth: 4, limit: 750 }),
      runtime.request("git/status", { threadId }),
      runtime.request("git/diff", { threadId, scope: "all" }),
      runtime.request("test/discover", { threadId }),
    ]);
    if (
      generation !== refreshGeneration.current ||
      activeThreadId.current !== threadId
    ) {
      return;
    }
    setState((current) => ({
      ...current,
      entries: files.status === "fulfilled" ? files.value.entries : [],
      entriesTruncated:
        files.status === "fulfilled" ? files.value.truncated : false,
      git: git.status === "fulfilled" ? git.value.status : null,
      diffs: diffs.status === "fulfilled" ? diffs.value.files : [],
      tests: tests.status === "fulfilled" ? tests.value.commands : [],
      loading: false,
      error: files.status === "rejected" ? errorMessage(files.reason) : null,
      gitError:
        git.status === "rejected"
            ? errorMessage(git.reason)
          : diffs.status === "rejected"
            ? errorMessage(diffs.reason)
            : null,
      testError:
        tests.status === "rejected" ? errorMessage(tests.reason) : null,
    }));
  }, [runtime, threadId]);

  useEffect(() => {
    workspaceGeneration.current += 1;
    setState(initialState);
    void refresh();
  }, [refresh, workspacePath]);

  const openFile = useCallback(
    async (path: string) => {
      if (!threadId) return;
      if (state.tabs.some((tab) => tab.path === path)) {
        setState((current) => ({ ...current, activePath: path, error: null }));
        return;
      }
      const generation = workspaceGeneration.current;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const result = await runtime.request("file/read", {
          threadId,
          path,
          maxBytes: 128 * 1024,
        });
        if (
          generation !== workspaceGeneration.current ||
          activeThreadId.current !== threadId
        ) {
          return;
        }
        setState((current) => {
          if (current.tabs.some((tab) => tab.path === result.file.path)) {
            return { ...current, activePath: result.file.path, loading: false };
          }
          return {
            ...current,
            tabs: [
              ...current.tabs,
              {
                path: result.file.path,
                file: result.file,
                draft: result.file.content,
              },
            ],
            activePath: result.file.path,
            loading: false,
          };
        });
      } catch (error) {
        if (
          generation !== workspaceGeneration.current ||
          activeThreadId.current !== threadId
        ) {
          return;
        }
        setState((current) => ({
          ...current,
          loading: false,
          error: errorMessage(error),
        }));
      }
    },
    [runtime, state.tabs, threadId],
  );

  const initialFile = options.initialFile ?? null;
  useEffect(() => {
    if (!initialFile || !threadId) return;
    const key = `${threadId}\0${initialFile}`;
    if (openedInitialRef.current === key) return;
    openedInitialRef.current = key;
    void openFile(initialFile);
  }, [initialFile, openFile, threadId]);

  const lastNotifiedPathRef = useRef(state.activePath);
  useEffect(() => {
    if (lastNotifiedPathRef.current === state.activePath) return;
    lastNotifiedPathRef.current = state.activePath;
    onActiveFileChangeRef.current?.(state.activePath);
  }, [state.activePath]);

  const selectTab = useCallback((path: string) => {
    setState((current) =>
      current.tabs.some((tab) => tab.path === path)
        ? { ...current, activePath: path, error: null }
        : current,
    );
  }, []);

  const closeTab = useCallback((path: string) => {
    setState((current) => {
      const index = current.tabs.findIndex((tab) => tab.path === path);
      if (index === -1) return current;
      const tabs = current.tabs.filter((tab) => tab.path !== path);
      const activePath =
        current.activePath === path
          ? (tabs[Math.min(index, tabs.length - 1)]?.path ?? null)
          : current.activePath;
      return { ...current, tabs, activePath };
    });
  }, []);

  const setDraft = useCallback((value: string) => {
    setState((current) => {
      if (!current.activePath) return current;
      return {
        ...current,
        tabs: current.tabs.map((tab) =>
          tab.path === current.activePath ? { ...tab, draft: value } : tab,
        ),
      };
    });
  }, []);

  const revertDraft = useCallback(() => {
    setState((current) => {
      if (!current.activePath) return current;
      return {
        ...current,
        tabs: current.tabs.map((tab) =>
          tab.path === current.activePath
            ? { ...tab, draft: tab.file.content }
            : tab,
        ),
      };
    });
  }, []);

  const saveFile = useCallback(async () => {
    if (!threadId) return;
    const tab = state.tabs.find(
      (candidate) => candidate.path === state.activePath,
    );
    if (!tab || tab.file.truncated) return;
    const generation = workspaceGeneration.current;
    const filePath = tab.path;
    const savedDraft = tab.draft;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const result = await runtime.request("file/write", {
        threadId,
        path: filePath,
        content: savedDraft,
        expectedSha256: tab.file.sha256,
      });
      if (
        generation !== workspaceGeneration.current ||
        activeThreadId.current !== threadId
      ) {
        return;
      }
      setState((current) => ({
        ...current,
        loading: false,
        tabs: current.tabs.map((candidate) =>
          candidate.path === filePath
            ? {
                ...candidate,
                file: result.file,
                draft:
                  candidate.draft === savedDraft
                    ? result.file.content
                    : candidate.draft,
              }
            : candidate,
        ),
      }));
      await refresh();
    } catch (error) {
      if (
        generation !== workspaceGeneration.current ||
        activeThreadId.current !== threadId
      ) {
        return;
      }
      setState((current) => ({
        ...current,
        loading: false,
        error: errorMessage(error),
      }));
    }
  }, [refresh, runtime, state.activePath, state.tabs, threadId]);

  const runTest = useCallback(
    async (turnId: string, commandId: string) => {
      if (!threadId) return;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const result = await runtime.request("test/run", {
          threadId,
          turnId,
          commandId,
          timeoutSeconds: 600,
        });
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          lastTestRun: result,
          loading: false,
          testError: null,
        }));
        await refresh();
      } catch (error) {
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          loading: false,
          testError: errorMessage(error),
        }));
      }
    },
    [refresh, runtime, threadId],
  );

  const discardChange = useCallback(
    async (file: FileDiff) => {
      if (!threadId) return;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        await runtime.request("git/discard", {
          threadId,
          path: file.path,
          expectedRevision: file.revision,
        });
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({ ...current, loading: false }));
        await refresh();
      } catch (error) {
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          loading: false,
          error: errorMessage(error),
        }));
      }
    },
    [refresh, runtime, threadId],
  );

  const applyHunk = useCallback(
    async (
      file: FileDiff,
      hunkIndex: number,
      action: "accept" | "reject",
    ) => {
      if (!threadId) return;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const result = await runtime.request("git/apply-hunk", {
          threadId,
          path: file.path,
          expectedRevision: file.revision,
          hunkIndex,
          action,
        });
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          loading: false,
          // The multi-tab workbench keeps per-tab state: update the tab that
          // holds this path and leave an unsaved draft in the user's hands.
          tabs: current.tabs.map((candidate) =>
            candidate.path === result.file.path
              ? {
                  ...candidate,
                  file: result.file,
                  draft:
                    candidate.draft === candidate.file.content
                      ? result.file.content
                      : candidate.draft,
                }
              : candidate,
          ),
        }));
        await refresh();
      } catch (error) {
        if (activeThreadId.current !== threadId) return;
        const message = errorMessage(error);
        await refresh();
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          loading: false,
          error: message,
        }));
      }
    },
    [refresh, runtime, threadId],
  );

  const readFileForContext = useCallback(
    async (path: string) => {
      if (!threadId) throw new Error("No active thread");
      const result = await runtime.request("file/read", {
        threadId,
        path,
        maxBytes: 128 * 1024,
      });
      if (activeThreadId.current !== threadId) {
        throw new Error("Thread changed");
      }
      return result.file;
    },
    [runtime, threadId],
  );

  const createWorktree = useCallback(async () => {
    if (!threadId) return;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      await runtime.request("git/worktree/create", { threadId });
      if (activeThreadId.current !== threadId) return;
      setState((current) => ({ ...current, loading: false }));
      await refresh();
    } catch (error) {
      if (activeThreadId.current !== threadId) return;
      setState((current) => ({
        ...current,
        loading: false,
        error: errorMessage(error),
      }));
    }
  }, [refresh, runtime, threadId]);

  const resolveWorktree = useCallback(
    async (disposition: "keep" | "clean", force = false) => {
      if (!threadId) return;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        await runtime.request("git/worktree/remove", {
          threadId,
          disposition,
          force,
          deleteBranch: false,
        });
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({ ...current, loading: false }));
        await refresh();
      } catch (error) {
        if (activeThreadId.current !== threadId) return;
        setState((current) => ({
          ...current,
          loading: false,
          error: errorMessage(error),
        }));
      }
    },
    [refresh, runtime, threadId],
  );

  const activeTab =
    state.tabs.find((tab) => tab.path === state.activePath) ?? null;

  return useMemo(
    () => ({
      ...state,
      file: activeTab?.file ?? null,
      draft: activeTab?.draft ?? "",
      activeTab,
      refresh,
      openFile,
      selectTab,
      closeTab,
      setDraft,
      revertDraft,
      saveFile,
      runTest,
      discardChange,
      applyHunk,
      readFileForContext,
      createWorktree,
      resolveWorktree,
    }),
    [
      activeTab,
      applyHunk,
      closeTab,
      createWorktree,
      discardChange,
      openFile,
      readFileForContext,
      refresh,
      resolveWorktree,
      revertDraft,
      runTest,
      saveFile,
      selectTab,
      setDraft,
      state,
    ],
  );
}
