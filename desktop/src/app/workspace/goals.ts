import { useCallback, useMemo } from "react";

import type {
  Goal,
  GoalCheck,
  GoalChecksConfirmParams,
  GoalSetParams,
  Thread,
} from "../../generated/app-server";
import type {
  GoalDefinitionInput,
  WorkspaceDispatch,
  WorkspaceDomainContext,
} from "./types";

export interface GoalsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  selectedThreadRef: WorkspaceDomainContext["selectedThreadRef"];
  withBusy: WorkspaceDomainContext["withBusy"];
  selectedThread: Thread | null;
  goal: Goal | null;
}

export async function loadGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThreadRef"
  >,
  threadId: string,
): Promise<void> {
  const result = await dependencies.runtime.request("thread/goal/get", { threadId });
  if (dependencies.selectedThreadRef.current !== threadId) return;
  dependencies.dispatch({
    type: "goal",
    goal: result.goal,
    outcome: result.outcome,
    reviews: result.reviews ?? [],
  });
}

export async function setGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
  input: GoalDefinitionInput,
): Promise<boolean> {
  const applied = await dependencies.withBusy(async () => {
    if (!dependencies.selectedThread) return false;
    const current = dependencies.goal;
    let result = await dependencies.runtime.request("thread/goal/set", {
      threadId: dependencies.selectedThread.id,
      objective: input.objective,
      tokenBudget: input.tokenBudget,
      ...(input.timeBudgetSeconds !== undefined
        ? { timeBudgetSeconds: input.timeBudgetSeconds }
        : {}),
      skills: input.skillIds as GoalSetParams["skills"],
      ...(current ? { expectedGoalId: current.id } : {}),
      start: true,
    });
    if (input.resume && result.goal && result.goal.status !== "active") {
      result = await dependencies.runtime.request("thread/goal/resume", {
        threadId: dependencies.selectedThread.id,
        expectedGoalId: result.goal.id,
      });
    }
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
    return true;
  });
  return applied === true;
}

export function pauseGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/pause", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function resumeGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/resume", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function continueGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/continue", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function clearGoalOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/clear", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function confirmGoalChecksOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
  checks: GoalCheck[],
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/checks/confirm", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
      checks: checks.map((check) => ({
        requirement: check.requirement,
        command: [...check.command],
      })) as GoalChecksConfirmParams["checks"],
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function dismissGoalChecksOperation(
  dependencies: Pick<
    GoalsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "goal" | "withBusy"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedThread || !dependencies.goal) return;
    const result = await dependencies.runtime.request("thread/goal/checks/dismiss", {
      threadId: dependencies.selectedThread.id,
      expectedGoalId: dependencies.goal.id,
    });
    dependencies.dispatch({
      type: "goal",
      goal: result.goal,
      outcome: result.outcome,
      reviews: result.reviews,
    });
  });
}

export function useGoalsDomain(dependencies: GoalsDependencies) {
  const {
    runtime,
    dispatch,
    selectedThreadRef,
    withBusy,
    selectedThread,
    goal,
  } = dependencies;

  const loadGoal = useCallback(
    (threadId: string) =>
      loadGoalOperation({ runtime, dispatch, selectedThreadRef }, threadId),
    [dispatch, runtime, selectedThreadRef],
  );

  const setGoal = useCallback(
    (input: GoalDefinitionInput) =>
      setGoalOperation(
        { runtime, dispatch, selectedThread, goal, withBusy },
        input,
      ),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const pauseGoal = useCallback(
    () => pauseGoalOperation({ runtime, dispatch, selectedThread, goal, withBusy }),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const resumeGoal = useCallback(
    () => resumeGoalOperation({ runtime, dispatch, selectedThread, goal, withBusy }),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const continueGoal = useCallback(
    () => continueGoalOperation({ runtime, dispatch, selectedThread, goal, withBusy }),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const clearGoal = useCallback(
    () => clearGoalOperation({ runtime, dispatch, selectedThread, goal, withBusy }),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const confirmGoalChecks = useCallback(
    (checks: GoalCheck[]) =>
      confirmGoalChecksOperation(
        { runtime, dispatch, selectedThread, goal, withBusy },
        checks,
      ),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  const dismissGoalChecks = useCallback(
    () =>
      dismissGoalChecksOperation(
        { runtime, dispatch, selectedThread, goal, withBusy },
      ),
    [dispatch, runtime, selectedThread, goal, withBusy],
  );

  return useMemo(
    () => ({
      loadGoal,
      setGoal,
      pauseGoal,
      resumeGoal,
      continueGoal,
      clearGoal,
      confirmGoalChecks,
      dismissGoalChecks,
    }),
    [
      loadGoal,
      setGoal,
      pauseGoal,
      resumeGoal,
      continueGoal,
      clearGoal,
      confirmGoalChecks,
      dismissGoalChecks,
    ],
  );
}
