/**
 * Mobile/web follow-up status: pending decisions the caller can act on plus
 * recent notifications addressed to the caller or the whole workspace. Every
 * field is minimal and already redacted; no tool input or signature is exposed.
 */

import type { AppContext } from "../http/context.ts";
import { badRequest } from "../http/errors.ts";
import { requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { listApprovals } from "../approvals/service.ts";
import { mayDecide, toPendingApprovalView } from "../approvals/follow-up.ts";
import { ROLE_RANK } from "../types.ts";
import { listNotificationsForUser, type NotificationOutboxRow } from "./store.ts";

interface StoredNotificationPayload {
  title: string;
  body: string;
  deepLink: string;
  data: Record<string, unknown>;
}

function parseNotificationPayload(json: string): StoredNotificationPayload {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { title: "", body: "", deepLink: "", data: {} };
    }
    const record = parsed as Record<string, unknown>;
    const data =
      typeof record.data === "object" && record.data !== null && !Array.isArray(record.data)
        ? (record.data as Record<string, unknown>)
        : {};
    return {
      title: typeof record.title === "string" ? record.title : "",
      body: typeof record.body === "string" ? record.body : "",
      deepLink: typeof record.deepLink === "string" ? record.deepLink : "",
      data,
    };
  } catch {
    return { title: "", body: "", deepLink: "", data: {} };
  }
}

function notificationView(row: NotificationOutboxRow): Record<string, unknown> {
  const payload = parseNotificationPayload(row.payloadJson);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    kind: row.kind,
    title: payload.title,
    body: payload.body,
    deepLink: payload.deepLink,
    data: payload.data,
    createdAt: row.createdAt,
    deliveryStatus: row.status,
    deliveredAt: row.deliveredAt,
  };
}

export function registerNotificationRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/follow-up", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    const role = requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const requestedLimit = Number(request.query.limit ?? 50);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(Math.trunc(requestedLimit), 100) : 50;

    const now = request.now();
    const canDecide = ROLE_RANK[role] >= ROLE_RANK.approver;
    const pendingRows = canDecide
      ? listApprovals(request.repo, workspaceId, { status: "pending" }, now).filter((row) =>
          mayDecide(row, identity, role),
        )
      : [];
    const pendingApprovals = pendingRows.map((row) => toPendingApprovalView(row, now, request.config));
    const notifications = listNotificationsForUser(request.repo, workspaceId, identity.userId, limit).map(
      notificationView,
    );

    return {
      body: {
        workspaceId,
        userId: identity.userId,
        role,
        serverTime: now.toISOString(),
        pendingApprovals,
        notifications,
        counts: {
          pendingApprovals: pendingApprovals.length,
          notifications: notifications.length,
        },
      },
    };
  });
}
