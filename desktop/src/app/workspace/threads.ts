import { useCallback, useMemo } from "react";

import type { Thread } from "../../generated/app-server";
import {
  PROJECT_KEY,
  THREAD_KEY,
  normalizeError,
  type LoadGoal,
  type LoadSettings,
  type ReplayThread,
  type SelectionStorage,
  type WorkspaceDispatch,
  type WorkspaceDomainContext,
} from "./types";

export interface ThreadsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  selectedThreadRef: WorkspaceDomainContext["selectedThreadRef"];
  eventStreamRef: WorkspaceDomainContext["eventStreamRef"];
  withBusy: WorkspaceDomainContext["withBusy"];
  selectedProjectId: string | null;
  threadList: Thread[];
  selectedThread: Thread | null;
  loadSettings: LoadSettings;
  loadGoal: LoadGoal;
  replayThread: ReplayThread;
  storage: SelectionStorage;
}

export function selectThreadForProject(
  threads: readonly Thread[],
  projectId: string,
  preferredThreadId?: string | null,
  allowCrossProjectPreferred = false,
): Thread | null {
  const preferred = threads.find(
    (thread) =>
      thread.id === preferredThreadId &&
      (allowCrossProjectPreferred || thread.projectId === projectId),
  );
  return (
    preferred ??
    threads.find((thread) => thread.projectId === projectId) ??
    null
  );
}

export async function resumeThreadOperation(
  dependencies: Pick<
    ThreadsDependencies,
    "runtime" | "dispatch" | "eventStreamRef"
  >,
  threadId: string,
): Promise<Thread | null> {
  try {
    const { thread } = await dependencies.runtime.request("thread/resume", {
      sessionId: threadId,
    });
    dependencies.dispatch({ type: "thread-unreadable", threadId: null });
    return thread;
  } catch (error) {
    if (normalizeError(error).code !== "THREAD_UNREADABLE") throw error;
    dependencies.eventStreamRef.current?.stop();
    dependencies.dispatch({ type: "trace-reset" });
    dependencies.dispatch({ type: "thread-unreadable", threadId });
    return null;
  }
}

export async function loadThreadsOperation(
  dependencies: Pick<
    ThreadsDependencies,
    | "runtime"
    | "dispatch"
    | "selectedThreadRef"
    | "eventStreamRef"
    | "loadGoal"
    | "replayThread"
    | "storage"
  > & { resumeThread: (threadId: string) => Promise<Thread | null> },
  projectId: string,
  preferredThreadId?: string | null,
  allowCrossProjectPreferred = false,
): Promise<Thread | null> {
  const result = await dependencies.runtime.request("thread/list", {
    includeArchived: false,
    limit: 500,
  });
  const selectedThread = selectThreadForProject(
    result.threads,
    projectId,
    preferredThreadId,
    allowCrossProjectPreferred,
  );
  const selected = selectedThread?.id ?? null;
  dependencies.dispatch({
    type: "threads",
    threads: result.threads,
    selectedThreadId: selected,
  });
  if (selectedThread && selectedThread.projectId !== projectId) {
    dependencies.dispatch({
      type: "select-project",
      projectId: selectedThread.projectId,
    });
    dependencies.dispatch({ type: "select-thread", threadId: selectedThread.id });
    dependencies.storage.setItem(PROJECT_KEY, selectedThread.projectId);
  }
  dependencies.selectedThreadRef.current = selected;
  if (!selected) dependencies.eventStreamRef.current?.stop();
  if (selected) {
    dependencies.storage.setItem(THREAD_KEY, selected);
    const resumed = await dependencies.resumeThread(selected);
    if (!resumed) return selectedThread;
    dependencies.dispatch({ type: "thread-upsert", thread: resumed });
    await dependencies.replayThread(selected);
    await dependencies.loadGoal(selected);
    return resumed;
  }
  return null;
}

export async function activateThreadOperation(
  dependencies: Pick<
    ThreadsDependencies,
    | "dispatch"
    | "selectedProjectId"
    | "selectedThreadRef"
    | "loadSettings"
    | "loadGoal"
    | "replayThread"
    | "storage"
  > & { resumeThread: (threadId: string) => Promise<Thread | null> },
  target: Thread,
): Promise<void> {
  if (target.projectId !== dependencies.selectedProjectId) {
    dependencies.dispatch({ type: "select-project", projectId: target.projectId });
    dependencies.storage.setItem(PROJECT_KEY, target.projectId);
  }
  const resumed = await dependencies.resumeThread(target.id);
  if (resumed) dependencies.dispatch({ type: "thread-upsert", thread: resumed });
  dependencies.dispatch({ type: "select-thread", threadId: target.id });
  dependencies.selectedThreadRef.current = target.id;
  dependencies.storage.setItem(THREAD_KEY, target.id);
  if (resumed) {
    await dependencies.replayThread(target.id);
    await dependencies.loadGoal(target.id);
  }
  await dependencies.loadSettings(target.projectId);
}

export function selectThreadOperation(
  dependencies: {
    threadList: Thread[];
    withBusy: ThreadsDependencies["withBusy"];
    activateThread: (thread: Thread) => Promise<void>;
  },
  threadId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const target = dependencies.threadList.find((thread) => thread.id === threadId);
    if (!target) return;
    await dependencies.activateThread(target);
  });
}

export function renameThreadOperation(
  dependencies: Pick<ThreadsDependencies, "runtime" | "dispatch" | "withBusy">,
  threadId: string,
  title: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const result = await dependencies.runtime.request("thread/rename", {
      threadId,
      title: cleanTitle,
    });
    dependencies.dispatch({ type: "thread-upsert", thread: result.thread });
  });
}

export async function removeThreadLocallyOperation(
  dependencies: {
    dispatch: WorkspaceDispatch;
    selectedThreadRef: ThreadsDependencies["selectedThreadRef"];
    eventStreamRef: ThreadsDependencies["eventStreamRef"];
    threadList: Thread[];
    storage: SelectionStorage;
    activateThread: (thread: Thread) => Promise<void>;
  },
  target: Thread,
): Promise<void> {
  const wasSelected = dependencies.selectedThreadRef.current === target.id;
  const remaining = dependencies.threadList.filter((thread) => thread.id !== target.id);
  dependencies.dispatch({ type: "thread-remove", threadId: target.id });
  if (!wasSelected) return;

  dependencies.selectedThreadRef.current = null;
  dependencies.eventStreamRef.current?.stop();
  dependencies.storage.removeItem(THREAD_KEY);
  const replacement =
    remaining
      .filter((thread) => thread.projectId === target.projectId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ??
    null;
  if (replacement) await dependencies.activateThread(replacement);
}

export function archiveThreadOperation(
  dependencies: {
    runtime: ThreadsDependencies["runtime"];
    threadList: Thread[];
    withBusy: ThreadsDependencies["withBusy"];
    removeThreadLocally: (thread: Thread) => Promise<void>;
  },
  threadId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const target = dependencies.threadList.find((thread) => thread.id === threadId);
    if (!target) return;
    await dependencies.runtime.request("thread/archive", { threadId });
    await dependencies.removeThreadLocally(target);
  });
}

export function deleteThreadOperation(
  dependencies: {
    runtime: ThreadsDependencies["runtime"];
    threadList: Thread[];
    withBusy: ThreadsDependencies["withBusy"];
    removeThreadLocally: (thread: Thread) => Promise<void>;
  },
  threadId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const target = dependencies.threadList.find((thread) => thread.id === threadId);
    if (!target) return;
    await dependencies.runtime.request("thread/delete", { threadId });
    await dependencies.removeThreadLocally(target);
  });
}

export function registerThreadOperation(
  dispatch: WorkspaceDispatch,
  thread: Thread,
): void {
  dispatch({ type: "thread-upsert", thread });
}

export function forkThreadOperation(
  dependencies: Pick<
    ThreadsDependencies,
    | "runtime"
    | "dispatch"
    | "selectedThreadRef"
    | "selectedThread"
    | "withBusy"
    | "replayThread"
    | "storage"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return;
    const forked = await dependencies.runtime.request("thread/fork", {
      threadId: dependencies.selectedThread.id,
      title: `Fork of ${dependencies.selectedThread.title}`,
    });
    const isolated = await dependencies.runtime.request("git/worktree/create", {
      threadId: forked.thread.id,
    });
    dependencies.dispatch({ type: "thread-upsert", thread: isolated.thread });
    dependencies.dispatch({
      type: "select-thread",
      threadId: isolated.thread.id,
    });
    dependencies.selectedThreadRef.current = isolated.thread.id;
    dependencies.storage.setItem(THREAD_KEY, isolated.thread.id);
    await dependencies.replayThread(isolated.thread.id);
  });
}

export function setThreadModelOperation(
  dependencies: Pick<
    ThreadsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "withBusy"
  >,
  model: string | null,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return;
    const result = await dependencies.runtime.request("thread/model", {
      threadId: dependencies.selectedThread.id,
      model,
    });
    dependencies.dispatch({ type: "thread-upsert", thread: result.thread });
  });
}

export function setThreadExecutionOperation(
  dependencies: Pick<
    ThreadsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "withBusy"
  >,
  connectionId: string | null,
  model: string | null,
  reasoningEffort: string | null,
  contextWindow: number | null,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return;
    const result = await dependencies.runtime.request("thread/execution/update", {
      threadId: dependencies.selectedThread.id,
      connectionId,
      model,
      reasoningEffort,
      contextWindow,
    });
    dependencies.dispatch({ type: "thread-upsert", thread: result.thread });
  });
}

export function useThreadsDomain(dependencies: ThreadsDependencies) {
  const {
    runtime,
    dispatch,
    selectedThreadRef,
    eventStreamRef,
    withBusy,
    selectedProjectId,
    threadList,
    selectedThread,
    loadSettings,
    loadGoal,
    replayThread,
    storage,
  } = dependencies;

  const resumeThread = useCallback(
    (threadId: string) =>
      resumeThreadOperation({ runtime, dispatch, eventStreamRef }, threadId),
    [dispatch, eventStreamRef, runtime],
  );

  const loadThreads = useCallback(
    (
      projectId: string,
      preferredThreadId?: string | null,
      allowCrossProjectPreferred = false,
    ) =>
      loadThreadsOperation(
        {
          runtime,
          dispatch,
          selectedThreadRef,
          eventStreamRef,
          loadGoal,
          replayThread,
          storage,
          resumeThread,
        },
        projectId,
        preferredThreadId,
        allowCrossProjectPreferred,
      ),
    [
      dispatch,
      eventStreamRef,
      loadGoal,
      replayThread,
      resumeThread,
      runtime,
      selectedThreadRef,
      storage,
    ],
  );

  const activateThread = useCallback(
    (target: Thread) =>
      activateThreadOperation(
        {
          dispatch,
          selectedProjectId,
          selectedThreadRef,
          loadSettings,
          loadGoal,
          replayThread,
          storage,
          resumeThread,
        },
        target,
      ),
    [
      dispatch,
      loadGoal,
      loadSettings,
      replayThread,
      resumeThread,
      selectedProjectId,
      selectedThreadRef,
      storage,
    ],
  );

  const selectThread = useCallback(
    (threadId: string) =>
      selectThreadOperation({ threadList, withBusy, activateThread }, threadId),
    [activateThread, threadList, withBusy],
  );

  const renameThread = useCallback(
    (threadId: string, title: string) =>
      renameThreadOperation({ runtime, dispatch, withBusy }, threadId, title),
    [dispatch, runtime, withBusy],
  );

  const removeThreadLocally = useCallback(
    (target: Thread) =>
      removeThreadLocallyOperation(
        {
          dispatch,
          selectedThreadRef,
          eventStreamRef,
          threadList,
          storage,
          activateThread,
        },
        target,
      ),
    [activateThread, dispatch, eventStreamRef, selectedThreadRef, storage, threadList],
  );

  const archiveThread = useCallback(
    (threadId: string) =>
      archiveThreadOperation(
        { runtime, threadList, withBusy, removeThreadLocally },
        threadId,
      ),
    [removeThreadLocally, runtime, threadList, withBusy],
  );

  const deleteThread = useCallback(
    (threadId: string) =>
      deleteThreadOperation(
        { runtime, threadList, withBusy, removeThreadLocally },
        threadId,
      ),
    [removeThreadLocally, runtime, threadList, withBusy],
  );

  const registerThread = useCallback(
    (thread: Thread) => registerThreadOperation(dispatch, thread),
    [dispatch],
  );

  const forkThread = useCallback(
    () =>
      forkThreadOperation({
        runtime,
        dispatch,
        selectedThreadRef,
        selectedThread,
        withBusy,
        replayThread,
        storage,
      }),
    [
      dispatch,
      replayThread,
      runtime,
      selectedThread,
      selectedThreadRef,
      storage,
      withBusy,
    ],
  );

  const setThreadModel = useCallback(
    (model: string | null) =>
      setThreadModelOperation(
        { runtime, dispatch, selectedThread, withBusy },
        model,
      ),
    [dispatch, runtime, selectedThread, withBusy],
  );

  const setThreadExecution = useCallback(
    (
      connectionId: string | null,
      model: string | null,
      reasoningEffort: string | null,
      contextWindow: number | null,
    ) =>
      setThreadExecutionOperation(
        { runtime, dispatch, selectedThread, withBusy },
        connectionId,
        model,
        reasoningEffort,
        contextWindow,
      ),
    [dispatch, runtime, selectedThread, withBusy],
  );

  return useMemo(
    () => ({
      loadThreads,
      forkThread,
      selectThread,
      renameThread,
      archiveThread,
      deleteThread,
      registerThread,
      setThreadModel,
      setThreadExecution,
    }),
    [
      loadThreads,
      forkThread,
      selectThread,
      renameThread,
      archiveThread,
      deleteThread,
      registerThread,
      setThreadModel,
      setThreadExecution,
    ],
  );
}
