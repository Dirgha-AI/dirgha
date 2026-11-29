/**
 * Workspaces (list, create, members, role checks).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";

export function registerWorkspaceRoutes(_router: Router, _ctx: AppContext): void {
  // endpoints land in this slice
}
