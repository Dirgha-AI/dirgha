/**
 * Desktop checkpoint and browser-proof evidence sync.
 *
 * The desktop app posts two kinds of opaque evidence — a session checkpoint
 * and a browser proof — and the control plane stores the payload verbatim so
 * a later reader can replay what the desktop proved. Reads need viewer, the
 * ingest needs approver plus CSRF. The payload is bounded to 2 MB and the
 * kind is allowlisted at both the route and the repository layers.
 */

import { randomToken } from "../lib/crypto.ts";
import { isRecord, requireString } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import {
  DESKTOP_EVIDENCE_MAX_BYTES,
  isDesktopEvidenceKind,
  type DesktopEvidenceKind,
  type DesktopEvidenceRow,
} from "../db/repository.ts";

const KINDS: readonly DesktopEvidenceKind[] = ["checkpoint", "browser-proof"];

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson) as unknown;
  } catch {
    return payloadJson;
  }
}

function evidenceDto(row: DesktopEvidenceRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    threadId: row.threadId,
    kind: row.kind,
    payload: parsePayload(row.payloadJson),
    createdAt: row.createdAt,
  };
}

function requireKind(value: unknown): DesktopEvidenceKind {
  if (!isDesktopEvidenceKind(value)) {
    throw badRequest(`Field "kind" must be one of ${KINDS.join(", ")}`);
  }
  return value;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 100;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw badRequest('Query parameter "limit" must be a positive integer');
  }
  return Math.min(parsed, 500);
}

export function registerDesktopEvidenceRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/desktop/evidence", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");

    const threadId = ctx.query.threadId?.trim() || undefined;
    const kindParam = ctx.query.kind?.trim() || undefined;
    const kind = kindParam === undefined ? undefined : requireKind(kindParam);
    const limit = parseLimit(ctx.query.limit);

    const items = ctx.repo
      .listDesktopEvidence(workspaceId, { threadId, kind, limit })
      .map(evidenceDto);
    return { body: { items } };
  });

  router.get("/api/v1/desktop/evidence/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    const id = ctx.params.id as string;
    const row = ctx.repo.desktopEvidenceById(id);
    if (!row) throw notFound("Desktop evidence not found");
    requireWorkspaceRole(ctx, identity, row.workspaceId, "viewer");
    return { body: { item: evidenceDto(row) } };
  });

  router.post("/api/v1/desktop/evidence/ingest", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId", { maxLength: 120 });
    const threadId = requireString(ctx.body, "threadId", { maxLength: 200 });
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const kind = requireKind(requireString(ctx.body, "kind", { maxLength: 32 }));

    const record = isRecord(ctx.body) ? ctx.body : {};
    if (!("payload" in record) || record.payload === undefined) {
      throw badRequest('Field "payload" is required');
    }
    if (!isRecord(record.payload)) {
      throw badRequest('Field "payload" must be an object');
    }
    const payloadJson = JSON.stringify(record.payload);
    if (Buffer.byteLength(payloadJson, "utf8") > DESKTOP_EVIDENCE_MAX_BYTES) {
      throw badRequest("Desktop evidence payload exceeds 2 MB");
    }

    const row = ctx.repo.createDesktopEvidence({
      id: `dev_${randomToken(12)}`,
      workspaceId,
      threadId,
      kind,
      payloadJson,
      createdBy: identity.userId,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { item: evidenceDto(row) } };
  });
}
