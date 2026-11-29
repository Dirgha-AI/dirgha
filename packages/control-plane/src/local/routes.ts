/**
 * `GET /api/v1/local/models` — what inference servers are running on this
 * machine, for the console's model picker.
 *
 * Deliberately unauthenticated and read-only: anyone on this host can see which
 * local models exist, and nothing else. It never proxies inference traffic.
 */

import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { probeLocalModels } from "./models.ts";

export function registerLocalModelRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/local/models", async () => ({
    body: await probeLocalModels(ctx.config.localModels),
  }));
}
