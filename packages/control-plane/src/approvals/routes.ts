/**
 * S2 approvals (intake, list, decide within 45s, SSE events).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";

export function registerApprovalRoutes(_router: Router, _ctx: AppContext): void {
  // endpoints land in this slice
}
