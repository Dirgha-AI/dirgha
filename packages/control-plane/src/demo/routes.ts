/**
 * Zero-key demo run (POST /demo/run) on the real LOKAHI gate.
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";

export function registerDemoRoutes(_router: Router, _ctx: AppContext): void {
  // endpoints land in this slice
}
