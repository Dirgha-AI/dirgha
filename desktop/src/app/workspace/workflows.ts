import { useCallback, useMemo } from "react";

import type {
  Thread,
  Turn,
  WorkflowRun,
  WorkflowStartParams,
} from "../../generated/app-server";
import type {
  WorkspaceDispatch,
  WorkspaceDomainContext,
} from "./types";

export interface WorkflowsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  withBusy: WorkspaceDomainContext["withBusy"];
  selectedThread: Thread | null;
  turns: Turn[];
  workflows: WorkflowRun[];
}

export function startWorkflowOperation(
  dependencies: Pick<
    WorkflowsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "withBusy"
  >,
  sourceType: WorkflowStartParams["sourceType"],
  source: string,
  options: NonNullable<WorkflowStartParams["options"]>,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return;
    const snapshot = await dependencies.runtime.request("workflow/start", {
      threadId: dependencies.selectedThread.id,
      kind: "paper2code",
      sourceType,
      source,
      options,
    });
    dependencies.dispatch({ type: "workflow-snapshot", snapshot });
  });
}

export function retryWorkflowOperation(
  dependencies: Pick<WorkflowsDependencies, "runtime" | "dispatch" | "withBusy">,
  workflowRunId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const snapshot = await dependencies.runtime.request("workflow/retry", {
      workflowRunId,
    });
    dependencies.dispatch({ type: "workflow-snapshot", snapshot });
  });
}

export function respondToWorkflowOperation(
  dependencies: Pick<WorkflowsDependencies, "runtime" | "withBusy">,
  workflowRunId: string,
  interactionId: string,
  action: "approve" | "modify" | "cancel",
  feedback?: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    await dependencies.runtime.request("workflow/respond", {
      workflowRunId,
      interactionId,
      response: {
        action,
        ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
      },
    });
  });
}

export function interruptOperation(
  dependencies: Pick<
    WorkflowsDependencies,
    "runtime" | "dispatch" | "turns" | "workflows" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const activeWorkflow = [...dependencies.workflows]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .find((workflow) =>
        ["queued", "running", "waiting"].includes(workflow.status),
      );
    if (activeWorkflow) {
      await dependencies.runtime.request("workflow/interrupt", {
        workflowRunId: activeWorkflow.id,
      });
      return;
    }
    const orderedTurns = [...dependencies.turns].sort(
      (left, right) => right.ordinal - left.ordinal,
    );
    const active =
      orderedTurns.find((turn) =>
        ["running", "waiting_approval"].includes(turn.status),
      ) ??
      orderedTurns.find((turn) => turn.status === "queued");
    if (!active) return;
    const result = await dependencies.runtime.request("turn/interrupt", {
      threadId: active.threadId,
      turnId: active.id,
    });
    dependencies.dispatch({
      type: "snapshot",
      snapshot: { turn: result.turn, items: [], approvals: [] },
    });
  });
}

export function useWorkflowsDomain(dependencies: WorkflowsDependencies) {
  const { runtime, dispatch, withBusy, selectedThread, turns, workflows } =
    dependencies;

  const startWorkflow = useCallback(
    (
      sourceType: WorkflowStartParams["sourceType"],
      source: string,
      options: NonNullable<WorkflowStartParams["options"]>,
    ) =>
      startWorkflowOperation(
        { runtime, dispatch, selectedThread, withBusy },
        sourceType,
        source,
        options,
      ),
    [dispatch, runtime, selectedThread, withBusy],
  );

  const retryWorkflow = useCallback(
    (workflowRunId: string) =>
      retryWorkflowOperation({ runtime, dispatch, withBusy }, workflowRunId),
    [dispatch, runtime, withBusy],
  );

  const respondToWorkflow = useCallback(
    (
      workflowRunId: string,
      interactionId: string,
      action: "approve" | "modify" | "cancel",
      feedback?: string,
    ) =>
      respondToWorkflowOperation(
        { runtime, withBusy },
        workflowRunId,
        interactionId,
        action,
        feedback,
      ),
    [runtime, withBusy],
  );

  const interrupt = useCallback(
    () => interruptOperation({ runtime, dispatch, turns, workflows, withBusy }),
    [dispatch, runtime, turns, workflows, withBusy],
  );

  return useMemo(
    () => ({
      startWorkflow,
      retryWorkflow,
      respondToWorkflow,
      interrupt,
    }),
    [startWorkflow, retryWorkflow, respondToWorkflow, interrupt],
  );
}
