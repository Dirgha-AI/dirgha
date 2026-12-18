/**
 * The route table. Slice modules register their own routes; this file is the
 * single place where they are wired, so no slice ever edits another's files.
 */

import type { Router } from "./http/router.ts";
import type { AppContext } from "./http/context.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { registerOAuthRoutes } from "./auth/oauth-routes.ts";
import { registerOidcRoutes } from "./auth/oidc-routes.ts";
import { registerWorkspaceRoutes } from "./workspaces/routes.ts";
import { registerWorkspaceFileRoutes } from "./workspaces/files.ts";
import { registerTokenRoutes } from "./tokens/routes.ts";
import { registerPolicyRoutes } from "./policies/routes.ts";
import { registerApprovalRoutes } from "./approvals/routes.ts";
import { registerTraceRoutes } from "./traces/routes.ts";
import { registerEvidenceRoutes } from "./evidence/routes.ts";
import { registerStackHealthRoutes } from "./stack/routes.ts";
import { registerScanRoutes } from "./scans/routes.ts";
import { registerDemoRoutes } from "./demo/routes.ts";
import { registerHealthRoutes } from "./health/routes.ts";
import { registerContactRoutes } from "./contact/routes.ts";
import { registerLeadRoutes } from "./leads/routes.ts";
import { registerLocalModelRoutes } from "./local/routes.ts";
import { registerChatRoutes } from "./chat/routes.ts";
import { registerChatStreamRoutes } from "./chat/stream.ts";
import { registerArtifactRoutes } from "./artifacts/routes.ts";
import { registerBillingRoutes } from "./billing/routes.ts";
import { registerSettingsRoutes } from "./settings/routes.ts";
import { registerSpecRoutes } from "./specs/routes.ts";
import { registerGithubRoutes } from "./github/routes.ts";
import { registerAgentRoutes } from "./agents/routes.ts";
import { registerAvatarRoutes } from "./avatars/routes.ts";
import { registerAvatarTeamRoutes } from "./avatars/team-routes.ts";
import { registerAvatarMemoryRoutes } from "./avatars/memory-routes.ts";
import { registerRunnerRoutes } from "./runners/routes.ts";
import { registerStateRoutes } from "./state/routes.ts";
import { registerAutomationRoutes } from "./automations/routes.ts";
import { registerRunRoutes } from "./runs/routes.ts";
import { registerRunCommentRoutes } from "./runs/comments.ts";
import { registerInviteRoutes } from "./workspaces/invites.ts";
import { registerAcpRoutes } from "./acp/routes.ts";
import { registerMcpRoutes } from "./mcp/routes.ts";
import { registerPilotRoutes } from "./pilot/routes.ts";
import { registerScimRoutes } from "./auth/scim-routes.ts";
import { registerObservabilityRoutes } from "./observability/routes.ts";

export function registerRoutes(router: Router, ctx: AppContext): void {
  registerHealthRoutes(router, ctx);
  registerObservabilityRoutes(router, ctx);
  registerAuthRoutes(router, ctx);
  registerOAuthRoutes(router, ctx);
  registerOidcRoutes(router, ctx);
  registerWorkspaceRoutes(router, ctx);
  registerWorkspaceFileRoutes(router, ctx);
  registerTokenRoutes(router, ctx);
  registerPolicyRoutes(router, ctx);
  registerApprovalRoutes(router, ctx);
  registerTraceRoutes(router, ctx);
  registerEvidenceRoutes(router, ctx);
  registerStackHealthRoutes(router, ctx);
  registerScanRoutes(router, ctx);
  registerDemoRoutes(router, ctx);
  registerContactRoutes(router, ctx);
  registerLeadRoutes(router, ctx);
  registerLocalModelRoutes(router, ctx);
  registerChatRoutes(router, ctx);
  registerChatStreamRoutes(router, ctx);
  registerArtifactRoutes(router, ctx);
  registerBillingRoutes(router, ctx);
  registerSettingsRoutes(router, ctx);
  registerSpecRoutes(router, ctx);
  registerGithubRoutes(router, ctx);
  registerAgentRoutes(router, ctx);
  registerAvatarRoutes(router, ctx);
  registerAvatarTeamRoutes(router, ctx);
  registerAvatarMemoryRoutes(router, ctx);
  registerRunnerRoutes(router, ctx);
  registerStateRoutes(router, ctx);
  registerAutomationRoutes(router, ctx);
  registerRunRoutes(router, ctx);
  registerRunCommentRoutes(router, ctx);
  registerInviteRoutes(router, ctx);
  registerAcpRoutes(router, ctx);
  registerMcpRoutes(router, ctx);
  registerPilotRoutes(router, ctx);
  registerScimRoutes(router, ctx);
}
