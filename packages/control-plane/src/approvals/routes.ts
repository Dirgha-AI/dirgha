/**
 * S2 approvals over HTTP: intake, status-truthful listing, decisions inside the
 * window, and the Server-Sent Events stream the UI subscribes to.
 */

import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { badRequest, gone, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import type { ApprovalStatus } from "../types.ts";
import {
  createApproval,
  decideApproval,
  listApprovals,
  publishApprovalEvent,
  toApprovalDto,
} from "./service.ts";

const APPROVAL_STATUSES: readonly ApprovalStatus[] = ["pending", "approved", "refused", "expired"];

function workspaceIdFromQuery(ctx: RequestContext): string {
  const workspaceId = ctx.query.workspaceId?.trim();
  if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
  return workspaceId;
}

function frame(event: { id: string; type: string; payload: unknown; createdAt: string; workspaceId: string }): string {
  return `event: dirgha\ndata: ${JSON.stringify(event)}\nid: ${event.id}\n\n`;
}

export function registerApprovalRoutes(router: Router, ctx: AppContext): void {
  router.post("/api/v1/approvals", async (request) => {
    const identity = requireIdentity(request);
    const body = isRecord(request.body) ? request.body : {};
    const workspaceId = requireString(body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const now = request.now();
    const row = createApproval(
      request.repo,
      request.config,
      {
        workspaceId,
        tool: requireString(body, "tool", { maxLength: 120 }),
        action: requireString(body, "action", { maxLength: 200 }),
        target: requireString(body, "target", { maxLength: 500 }),
        input: body.input,
        hostDigest: requireString(body, "hostDigest", { maxLength: 128 }),
        ruleId: optionalString(body, "ruleId"),
        ttlSeconds: body.ttlSeconds === undefined ? null : (body.ttlSeconds as number | null),
        requestedBy: identity.userId,
      },
      now,
    );

    const approval = toApprovalDto(row, now);
    publishApprovalEvent(request, "approval.requested", workspaceId, approval);
    return { status: 201, body: { approval } };
  });

  router.get("/api/v1/approvals", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const statusParam = request.query.status?.trim();
    if (statusParam && !APPROVAL_STATUSES.includes(statusParam as ApprovalStatus)) {
      throw badRequest(`Query parameter "status" must be one of ${APPROVAL_STATUSES.join(", ")}`);
    }

    const now = request.now();
    const rows = listApprovals(
      request.repo,
      workspaceId,
      { status: statusParam as ApprovalStatus | undefined },
      now,
    );
    return {
      body: {
        approvals: rows.map((row) => toApprovalDto(row, now)),
        serverTime: now.toISOString(),
      },
    };
  });

  router.post("/api/v1/approvals/:id/decide", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const body = isRecord(request.body) ? request.body : {};
    const decision = requireString(body, "decision").toLowerCase();
    if (decision !== "approve" && decision !== "refuse") {
      throw badRequest('Field "decision" must be "approve" or "refuse"');
    }

    const approvalId = request.params.id as string;
    const existing = request.repo.approvalById(approvalId);
    if (!existing) throw notFound("Approval not found");
    requireWorkspaceRole(request, identity, existing.workspaceId, "approver");

    const now = request.now();
    const outcome = decideApproval(
      request.repo,
      request.config,
      {
        approvalId,
        decision,
        note: optionalString(body, "note"),
        decidedBy: identity.userId,
      },
      now,
    );

    if (outcome.kind === "expired") {
      const expired = toApprovalDto(outcome.approval, now);
      publishApprovalEvent(request, "approval.expired", expired.workspaceId, expired);
      throw gone("The approval window has expired", { approvalId, status: "expired" });
    }

    const approval = toApprovalDto(outcome.approval, now);
    publishApprovalEvent(request, "approval.decided", approval.workspaceId, approval);
    return { body: { approval } };
  });

  router.get("/api/v1/events", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const { req, res } = request;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();

    let closed = false;
    const write = (event: Parameters<typeof frame>[0]): void => {
      if (!closed) res.write(frame(event));
    };

    const unsubscribe = request.events.subscribe(workspaceId, write);
    const lastEventId = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : undefined;
    for (const replay of request.events.replay(workspaceId, lastEventId)) write(replay);

    const ping = setInterval(() => {
      if (!closed) res.write(": ping\n\n");
    }, 15_000);
    ping.unref?.();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);

    // The shared request plumbing ends any response whose handler returns no
    // result. This stream must outlive the handler, so it is marked as already
    // ended for that check while the socket itself stays open.
    Object.defineProperty(res, "writableEnded", { value: true, configurable: true });
    return undefined;
  });
}
