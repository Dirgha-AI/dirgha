/**
 * Swarm observability & spend routes (AV16).
 *
 *   GET /api/v1/workspaces/:wid/avatar-observability         viewer snapshot
 *   GET /api/v1/workspaces/:wid/avatar-observability/export  admin JSON/CSV export
 *
 * The snapshot is a read-only dashboard projection of existing workspace
 * records (Avatars, teams, relays/legs, runs and their event journals). The
 * export adds the full cost ledger and sanitized audit events; every string is
 * redacted and sensitive keys are dropped before serialization. Another
 * workspace's data is unreachable because every query is workspace-scoped.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest } from "../http/errors.ts";
import { requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import {
  buildSwarmObservabilityExport,
  buildSwarmObservabilitySnapshot,
  swarmObservabilityToCsv,
} from "./observability.ts";

const BASE = "/api/v1/workspaces/:wid/avatar-observability";

function writeText(ctx: RequestContext, text: string, headers: Record<string, string>): undefined {
  for (const [name, value] of Object.entries(headers)) ctx.res.setHeader(name, value);
  ctx.res.setHeader("content-length", String(Buffer.byteLength(text)));
  ctx.res.writeHead(200);
  ctx.res.end(text);
  return undefined;
}

export function registerAvatarObservabilityRoutes(router: Router, _ctx: AppContext): void {
  router.get(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const snapshot = buildSwarmObservabilitySnapshot(
      ctx.repo,
      workspaceId,
      ctx.now().toISOString(),
    );
    return { body: snapshot };
  });

  router.get(`${BASE}/export`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const rawFormat = (ctx.query.format ?? "json").trim().toLowerCase();
    if (rawFormat !== "json" && rawFormat !== "csv") {
      throw badRequest('Query parameter "format" must be "json" or "csv"');
    }
    const document = buildSwarmObservabilityExport(
      ctx.repo,
      workspaceId,
      ctx.now().toISOString(),
    );
    if (rawFormat === "csv") {
      return writeText(ctx, swarmObservabilityToCsv(document), {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="dirgha-swarm-observability.csv"',
      });
    }
    return writeText(ctx, JSON.stringify(document), {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": 'attachment; filename="dirgha-swarm-observability.json"',
    });
  });
}
