/**
 * Liveness/health for load balancers and deploy checks.
 *
 * The body is a fixed shape: status, service, version, time and one boolean per
 * dependency. It is deliberately built from constants plus a single `SELECT 1`,
 * so no configuration value — key, webhook URL, database path — can reach the
 * response even if a future edit adds a field by accident.
 */

import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";

export const SERVICE = "dirgha-control-plane";
export const VERSION = "0.1.0";

/** True when the SQLite handle still answers. Never throws, never reports why. */
export function databaseHealthy(ctx: Pick<AppContext, "repo">): boolean {
  try {
    ctx.repo.db.prepare("SELECT 1 AS ok").get();
    return true;
  } catch {
    return false;
  }
}

export function registerHealthRoutes(router: Router, ctx: AppContext): void {
  const handler = async () => {
    const database = databaseHealthy(ctx);
    return {
      status: database ? 200 : 503,
      body: {
        status: database ? "ok" : "degraded",
        service: SERVICE,
        version: VERSION,
        time: ctx.now().toISOString(),
        checks: { database: database ? "ok" : "unavailable" },
      },
    };
  };

  // `/api/health` is the public probe; `/api/v1/health` stays for existing
  // clients and the container healthcheck.
  router.get("/api/health", handler);
  router.get("/api/v1/health", handler);
}
