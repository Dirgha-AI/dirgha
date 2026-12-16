import { useCallback, useMemo } from "react";

import type { ApprovalDecision } from "../../generated/app-server";
import type {
  WorkspaceDispatch,
  WorkspaceDomainContext,
} from "./types";

export interface ApprovalsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  withBusy: WorkspaceDomainContext["withBusy"];
}

export function respondToApprovalOperation(
  dependencies: ApprovalsDependencies,
  approvalId: string,
  decision: ApprovalDecision,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const result = await dependencies.runtime.request("approval/respond", {
      approvalId,
      decision,
    });
    dependencies.dispatch({ type: "approval-upsert", approval: result.approval });
  });
}

export function useApprovalsDomain(dependencies: ApprovalsDependencies) {
  const { runtime, dispatch, withBusy } = dependencies;
  const respondToApproval = useCallback(
    (approvalId: string, decision: ApprovalDecision) =>
      respondToApprovalOperation(
        { runtime, dispatch, withBusy },
        approvalId,
        decision,
      ),
    [dispatch, runtime, withBusy],
  );

  return useMemo(
    () => ({ respondToApproval }),
    [respondToApproval],
  );
}
