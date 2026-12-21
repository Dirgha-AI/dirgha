import { useMemo } from "react";

import type { ClientRuntime } from "../../rpc/contracts";
import { AppServerGitClient } from "./client";
import type { GitWorkspaceClient } from "./client";

/** Build one app-server Git client for a thread, memoized. */
export function useGitPanelClient(
  runtime: ClientRuntime | null,
  threadId: string | null,
): GitWorkspaceClient | null {
  return useMemo(
    () => (runtime && threadId ? new AppServerGitClient(runtime, threadId) : null),
    [runtime, threadId],
  );
}
