import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { Event } from "../generated/app-server";
import type {
  AnyRpcNotification,
  ClientRuntime,
  SidecarStatus,
} from "../rpc/contracts";
import { ThreadEventStream } from "./threadEventStream";
import { initialWorkspaceState, workspaceReducer } from "./workspaceState";
import { useApprovalsDomain } from "./workspace/approvals";
import { useGoalsDomain } from "./workspace/goals";
import { useProjectsDomain } from "./workspace/projects";
import { useSettingsDomain } from "./workspace/settings";
import { useThreadsDomain } from "./workspace/threads";
import { useTurnsDomain } from "./workspace/turns";
import {
  browserSelectionStorage,
  normalizeError,
  runWithBusy,
  type WorkspaceController,
} from "./workspace/types";
import { useWorkflowsDomain } from "./workspace/workflows";

export type { GoalDefinitionInput, WorkspaceController } from "./workspace/types";

function isEvent(value: unknown): value is Event {
  return (
    typeof value === "object" &&
    value !== null &&
    "sequence" in value &&
    Number.isSafeInteger((value as { sequence?: unknown }).sequence) &&
    (value as { sequence: number }).sequence > 0
  );
}

export function useWorkspaceController(runtime: ClientRuntime): WorkspaceController {
  const { t } = useTranslation();
  const [state, dispatch] = useReducer(workspaceReducer, initialWorkspaceState);
  const selectedThreadRef = useRef<string | null>(null);
  const loadedRuntimeRef = useRef(false);
  const eventStreamRef = useRef<ThreadEventStream | null>(null);
  const eventListenersRef = useRef(new Set<(event: Event) => void>());
  const subscribeEvents = useCallback((listener: (event: Event) => void) => {
    eventListenersRef.current.add(listener);
    return () => {
      eventListenersRef.current.delete(listener);
    };
  }, []);

  const reportError = useCallback((error: unknown) => {
    dispatch({ type: "error", error: normalizeError(error) });
  }, []);

  const replayThread = useCallback(
    async (threadId: string) => {
      if (selectedThreadRef.current !== threadId) return;
      eventStreamRef.current?.stop();
      dispatch({ type: "trace-reset" });
      const stream = new ThreadEventStream(
        runtime,
        threadId,
        (event) => {
          if (selectedThreadRef.current === threadId) {
            dispatch({ type: "event", event });
          }
        },
        reportError,
        () => {
          if (selectedThreadRef.current === threadId) {
            dispatch({ type: "history-loaded" });
            dispatch({ type: "live-stale" });
          }
        },
      );
      eventStreamRef.current = stream;
      await stream.recover();
    },
    [reportError, runtime],
  );

  const withBusy = useCallback(
    <Result,>(operation: () => Promise<Result>) =>
      runWithBusy({ dispatch, reportError }, operation),
    [dispatch, reportError],
  );

  const selectedProject =
    state.projects.find((project) => project.id === state.selectedProjectId) ?? null;
  const selectedThread =
    state.threads.find((thread) => thread.id === state.selectedThreadId) ?? null;

  const domainContext = {
    runtime,
    dispatch,
    selectedThreadRef,
    eventStreamRef,
    reportError,
    withBusy,
  };
  const settings = useSettingsDomain({
    ...domainContext,
    selectedProject,
    selectedThread,
    settings: state.settings,
    t,
  });
  const goals = useGoalsDomain({
    ...domainContext,
    selectedThread,
    goal: state.goal,
  });
  const threads = useThreadsDomain({
    ...domainContext,
    selectedProjectId: state.selectedProjectId,
    threadList: state.threads,
    selectedThread,
    loadSettings: settings.loadSettings,
    loadGoal: goals.loadGoal,
    replayThread,
    storage: browserSelectionStorage,
  });
  const projects = useProjectsDomain({
    ...domainContext,
    selectedProject,
    loadedRuntimeRef,
    loadSettings: settings.loadSettings,
    loadThreads: threads.loadThreads,
    replayThread,
    storage: browserSelectionStorage,
  });
  const turns = useTurnsDomain({
    ...domainContext,
    selectedThread,
    turns: state.turns,
  });
  const workflows = useWorkflowsDomain({
    ...domainContext,
    selectedThread,
    turns: state.turns,
    workflows: state.workflows,
  });
  const approvals = useApprovalsDomain(domainContext);
  const { loadProjects } = projects;

  // A missed live delta leaves a gap in streamed text; the Turn's current
  // items have the text so far. One read per Turn at a time.
  const fillingRef = useRef(new Set<string>());
  useEffect(() => {
    for (const turnId of state.liveGaps) {
      if (fillingRef.current.has(turnId)) continue;
      fillingRef.current.add(turnId);
      void runtime
        .request("turn/read", { turnId })
        .then(
          (result) => dispatch({ type: "live-text", turnId, items: result.items }),
          // Best effort: the item's completion carries its whole text, and
          // the next missed delta tries again.
          () => dispatch({ type: "live-text", turnId, items: [] }),
        )
        .finally(() => fillingRef.current.delete(turnId));
    }
  }, [runtime, state.liveGaps]);

  useEffect(() => {
    let disposed = false;
    const cleanups: Array<() => void> = [];

    const acceptStatus = (status: SidecarStatus) => {
      if (disposed) return;
      dispatch({ type: "runtime", status });
      if (status.phase === "ready") {
        void loadProjects();
      } else {
        loadedRuntimeRef.current = false;
        eventStreamRef.current?.stop();
      }
    };

    const acceptNotification = (notification: AnyRpcNotification) => {
      if (disposed) return;
      if (notification.method === "item.delta") {
        if (notification.params.threadId === selectedThreadRef.current) {
          dispatch({ type: "live-delta", delta: notification.params });
        }
        return;
      }
      if (notification.method === "server.warning") {
        if (notification.params.replayRequired === true) {
          void eventStreamRef.current?.recover().catch(reportError);
        }
        return;
      }
      if (isEvent(notification.params)) {
        for (const listener of eventListenersRef.current) {
          try {
            listener(notification.params);
          } catch {
            // Subscribers must never interrupt the runtime's state flow.
          }
        }
        const threadId = selectedThreadRef.current;
        if (threadId === notification.params.threadId) {
          if (eventStreamRef.current?.threadId === threadId) {
            eventStreamRef.current.receive(notification.params);
          }
        } else if (notification.method === "thread.updated") {
          dispatch({ type: "event", event: notification.params });
        }
      }
    };

    void (async () => {
      const register = async (subscription: Promise<() => void>) => {
        const cleanup = await subscription;
        if (disposed) cleanup();
        else cleanups.push(cleanup);
      };
      try {
        // Install live delivery before status can trigger the first replay.
        await register(runtime.onNotification(acceptNotification));
        if (disposed) return;
        await register(runtime.onStatus(acceptStatus));
        if (disposed) return;
        await register(
          runtime.onLog((message) => {
            if (!disposed) dispatch({ type: "log", message });
          }),
        );
        if (disposed) return;
        acceptStatus(await runtime.status());
      } catch (error) {
        if (!disposed) reportError(error);
      }
    })();

    return () => {
      disposed = true;
      eventStreamRef.current?.stop();
      loadedRuntimeRef.current = false;
      for (const cleanup of cleanups) cleanup();
    };
  }, [loadProjects, reportError, runtime]);

  const restartRuntime = useCallback(
    () =>
      withBusy(async () => {
        loadedRuntimeRef.current = false;
        const status = await runtime.restart();
        dispatch({ type: "runtime", status });
        if (status.phase === "ready") await loadProjects();
      }),
    [loadProjects, runtime, withBusy],
  );

  return useMemo(
    () => ({
      state,
      selectedProject,
      selectedThread,
      openProject: projects.openProject,
      selectProject: projects.selectProject,
      trustProject: projects.trustProject,
      createThread: projects.createThread,
      forkThread: threads.forkThread,
      selectThread: threads.selectThread,
      renameThread: threads.renameThread,
      archiveThread: threads.archiveThread,
      deleteThread: threads.deleteThread,
      registerThread: threads.registerThread,
      setThreadModel: threads.setThreadModel,
      setThreadExecution: threads.setThreadExecution,
      setAccessPreset: settings.setAccessPreset,
      refreshSettings: settings.refreshSettings,
      updateSettings: settings.updateSettings,
      setGoal: goals.setGoal,
      pauseGoal: goals.pauseGoal,
      resumeGoal: goals.resumeGoal,
      continueGoal: goals.continueGoal,
      clearGoal: goals.clearGoal,
      confirmGoalChecks: goals.confirmGoalChecks,
      dismissGoalChecks: goals.dismissGoalChecks,
      sendTurn: turns.sendTurn,
      queueTurn: turns.queueTurn,
      retryTurn: turns.retryTurn,
      interruptTurn: turns.interruptTurn,
      pickContextFiles: turns.pickContextFiles,
      pickWorkflowFile: turns.pickWorkflowFile,
      startWorkflow: workflows.startWorkflow,
      retryWorkflow: workflows.retryWorkflow,
      respondToWorkflow: workflows.respondToWorkflow,
      interrupt: workflows.interrupt,
      respondToApproval: approvals.respondToApproval,
      selectItem: (itemId: string | null) => dispatch({ type: "select-item", itemId }),
      subscribeEvents,
      restartRuntime,
      dismissError: () => dispatch({ type: "error", error: null }),
    }),
    [
      state,
      selectedProject,
      selectedThread,
      projects,
      threads,
      settings,
      goals,
      turns,
      workflows,
      approvals,
      subscribeEvents,
      restartRuntime,
    ],
  );
}
