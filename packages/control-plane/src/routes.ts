/**
 * The route table. Slice modules register their own routes; this file is the
 * single place where they are wired, so no slice ever edits another's files.
 */

import type { Router } from "./http/router.ts";
import type { AppContext } from "./http/context.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { registerWorkspaceRoutes } from "./workspaces/routes.ts";
import { registerTokenRoutes } from "./tokens/routes.ts";
import { registerPolicyRoutes } from "./policies/routes.ts";
import { registerApprovalRoutes } from "./approvals/routes.ts";
import { registerTraceRoutes } from "./traces/routes.ts";
import { registerScanRoutes } from "./scans/routes.ts";
import { registerDemoRoutes } from "./demo/routes.ts";

export function registerRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/health", async () => ({
    body: {
      status: "ok",
      service: "dirgha-control-plane",
      version: "0.1.0",
      time: ctx.now().toISOString(),
    },
  }));

  registerAuthRoutes(router, ctx);
  registerWorkspaceRoutes(router, ctx);
  registerTokenRoutes(router, ctx);
  registerPolicyRoutes(router, ctx);
  registerApprovalRoutes(router, ctx);
  registerTraceRoutes(router, ctx);
  registerScanRoutes(router, ctx);
  registerDemoRoutes(router, ctx);
}
