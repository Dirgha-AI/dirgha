import { useCallback, useMemo } from "react";

import type { Thread, Turn, TurnStartParams } from "../../generated/app-server";
import {
  latestExecutingTurn,
  sendInteractiveTurn,
  type InteractiveDelivery,
} from "../interactiveTurnRouter";
import type {
  WorkspaceDispatch,
  WorkspaceDomainContext,
} from "./types";

export interface TurnsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  selectedThreadRef: WorkspaceDomainContext["selectedThreadRef"];
  reportError: WorkspaceDomainContext["reportError"];
  withBusy: WorkspaceDomainContext["withBusy"];
  selectedThread: Thread | null;
  turns: Turn[];
}

export function titleFromPrompt(prompt: string): string {
  return (prompt.trim().split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 60);
}

export async function sendTurnOperation(
  dependencies: Pick<
    TurnsDependencies,
    | "runtime"
    | "dispatch"
    | "selectedThread"
    | "turns"
    | "reportError"
    | "withBusy"
  >,
  prompt: string,
  skillIds: string[] = [],
  messageId?: string,
): Promise<InteractiveDelivery | null> {
  const { selectedThread } = dependencies;
  if (!selectedThread) return null;
  const shouldTitleSession =
    selectedThread.title === "New task" && dependencies.turns.length === 0;
  const active = latestExecutingTurn(dependencies.turns, selectedThread.id);
  const result = await dependencies.withBusy(() =>
    sendInteractiveTurn(dependencies.runtime, {
      threadId: selectedThread.id,
      prompt,
      cachedActiveTurnId: active?.id ?? null,
      skillIds,
      // A queued message keeps its idempotency key across retries; a fresh
      // draft lets the router mint one.
      ...(messageId ? { messageId } : {}),
    }),
  );
  if (!result) return null;
  if (result.delivery === "started" || result.delivery === "queued") {
    dependencies.dispatch({ type: "snapshot", snapshot: result.snapshot });
  } else {
    dependencies.dispatch({
      type: "snapshot",
      snapshot: { turn: result.turn, items: [], approvals: [] },
    });
  }
  if (
    (result.delivery === "started" || result.delivery === "queued") &&
    shouldTitleSession
  ) {
    const title = titleFromPrompt(prompt);
    if (title) {
      try {
        const renamed = await dependencies.runtime.request("thread/rename", {
          threadId: selectedThread.id,
          title,
        });
        dependencies.dispatch({ type: "thread-upsert", thread: renamed.thread });
      } catch (error) {
        dependencies.reportError(error);
      }
    }
  }
  return result.delivery;
}

export function retryTurnOperation(
  dependencies: Pick<
    TurnsDependencies,
    "runtime" | "dispatch" | "turns" | "withBusy"
  > & { selectedThreadId: string | null },
  turnId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const turn = dependencies.turns.find((candidate) => candidate.id === turnId);
    if (!turn || turn.threadId !== dependencies.selectedThreadId) return;
    const snapshot = await dependencies.runtime.request("turn/retry", {
      turnId,
      // Resolve the Session's current selection so a provider or model
      // configured after the failure is used instead of the frozen profile.
      useCurrentSelection: true,
    });
    dependencies.dispatch({ type: "snapshot", snapshot });
  });
}

export async function queueTurnOperation(
  dependencies: Pick<
    TurnsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "withBusy"
  >,
  prompt: string,
  skillIds: string[] = [],
): Promise<boolean> {
  const accepted = await dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return;
    const snapshot = await dependencies.runtime.request("turn/enqueue", {
      threadId: dependencies.selectedThread.id,
      prompt,
      messageId: `desktop-${crypto.randomUUID()}`,
      ...(skillIds.length
        ? { skills: skillIds as TurnStartParams["skills"] }
        : {}),
    });
    dependencies.dispatch({ type: "snapshot", snapshot });
    return true;
  });
  return accepted === true;
}

export function interruptTurnOperation(
  dependencies: Pick<
    TurnsDependencies,
    "runtime" | "dispatch" | "turns" | "withBusy"
  >,
  turnId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const turn = dependencies.turns.find((candidate) => candidate.id === turnId);
    if (!turn || !["queued", "running", "waiting_approval"].includes(turn.status)) {
      return;
    }
    const result = await dependencies.runtime.request("turn/interrupt", {
      threadId: turn.threadId,
      turnId,
    });
    dependencies.dispatch({
      type: "snapshot",
      snapshot: { turn: result.turn, items: [], approvals: [] },
    });
  });
}

export function pickWorkflowFileOperation(
  dependencies: Pick<
    TurnsDependencies,
    "runtime" | "selectedThreadRef"
  >,
): Promise<string | null> {
  return dependencies.runtime.pickFile(
    dependencies.selectedThreadRef.current ?? undefined,
  );
}

export function pickContextFilesOperation(
  dependencies: Pick<
    TurnsDependencies,
    "runtime" | "selectedThreadRef"
  >,
): Promise<string[]> {
  return dependencies.runtime.pickContextFiles(
    dependencies.selectedThreadRef.current ?? undefined,
  );
}

export function useTurnsDomain(dependencies: TurnsDependencies) {
  const {
    runtime,
    dispatch,
    selectedThreadRef,
    reportError,
    withBusy,
    selectedThread,
    turns,
  } = dependencies;

  const sendTurn = useCallback(
    (prompt: string, skillIds: string[] = [], messageId?: string) =>
      sendTurnOperation(
        {
          runtime,
          dispatch,
          selectedThread,
          turns,
          reportError,
          withBusy,
        },
        prompt,
        skillIds,
        messageId,
      ),
    [dispatch, reportError, runtime, selectedThread, turns, withBusy],
  );

  const retryTurn = useCallback(
    (turnId: string) =>
      retryTurnOperation(
        {
          runtime,
          dispatch,
          selectedThreadId: selectedThread?.id ?? null,
          turns,
          withBusy,
        },
        turnId,
      ),
    [dispatch, runtime, selectedThread?.id, turns, withBusy],
  );

  const queueTurn = useCallback(
    (prompt: string, skillIds: string[] = []) =>
      queueTurnOperation(
        { runtime, dispatch, selectedThread, withBusy },
        prompt,
        skillIds,
      ),
    [dispatch, runtime, selectedThread, withBusy],
  );

  const interruptTurn = useCallback(
    (turnId: string) =>
      interruptTurnOperation(
        { runtime, dispatch, turns, withBusy },
        turnId,
      ),
    [dispatch, runtime, turns, withBusy],
  );

  const pickWorkflowFile = useCallback(
    () => pickWorkflowFileOperation({ runtime, selectedThreadRef }),
    [runtime, selectedThreadRef],
  );

  const pickContextFiles = useCallback(
    () => pickContextFilesOperation({ runtime, selectedThreadRef }),
    [runtime, selectedThreadRef],
  );

  return useMemo(
    () => ({
      sendTurn,
      queueTurn,
      retryTurn,
      interruptTurn,
      pickContextFiles,
      pickWorkflowFile,
    }),
    [
      sendTurn,
      queueTurn,
      retryTurn,
      interruptTurn,
      pickContextFiles,
      pickWorkflowFile,
    ],
  );
}
