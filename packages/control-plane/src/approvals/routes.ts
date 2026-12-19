/**
 * S2 approvals over HTTP: intake, status-truthful listing, decisions inside the
 * window, and the Server-Sent Events stream the UI subscribes to.
 */

import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { badRequest, conflict, gone, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { ROLE_RANK, type ApprovalNotify, type ApprovalStatus, type Role } from "../types.ts";
import { applyApprovedCaptainAction, type CaptainApplyResult } from "../avatars/captain-apply.ts";
import { applyApprovedRelayAction, RELAY_APPROVAL_TOOL, type RelayApplyResult } from "../avatars/relay-apply.ts";
import { sendApprovalEmail } from "./notify.ts";
import {
  decisionResultByApproval,
  idempotencyByKey,
  saveDecisionIdempotency,
  saveDecisionResult,
  toPendingApprovalView,
} from "./follow-up.ts";
import {
  assertMayDecide,
  createApproval,
  decideApproval,
  listApprovals,
  publishApprovalEvent,
  toApprovalDto,
} from "./service.ts";

const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "refused",
  "expired",
  "expired_unowned",
];

const NOTIFY_MODES: readonly ApprovalNotify[] = ["none", "email"];

/** Everyone who should hear about a routed approval, from real member rows. */
function recipientsFor(ctx: RequestContext, workspaceId: string, assigneeUserId: string | null, assigneeRole: string | null): string[] {
  if (assigneeUserId) {
    const user = ctx.repo.userById(assigneeUserId);
    return user ? [user.email] : [];
  }
  const floor = ROLE_RANK[(assigneeRole as Role | null) ?? "approver"] ?? ROLE_RANK.approver;
  return ctx.repo
    .listMembers(workspaceId)
    .filter((member) => ROLE_RANK[member.role] >= floor)
    .map((member) => ctx.repo.userById(member.userId)?.email)
    .filter((email): email is string => typeof email === "string" && email.length > 0);
}

function workspaceIdFromQuery(ctx: RequestContext): string {
  const workspaceId = ctx.query.workspaceId?.trim();
  if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
  return workspaceId;
}

function frame(event: { id: string; type: string; payload: unknown; createdAt: string; workspaceId: string }): string {
  return `event: dirgha\ndata: ${JSON.stringify(event)}\nid: ${event.id}\n\n`;
}

function idempotencyKeyOf(request: RequestContext): string | undefined {
  const header = request.req.headers["idempotency-key"];
  const raw =
    typeof header === "string" && header.trim().length > 0
      ? header.trim()
      : optionalString(request.body, "idempotencyKey");
  if (!raw) return undefined;
  if (raw.length > 200) throw badRequest('Idempotency key must be at most 200 characters');
  return raw;
}

function storedBody(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

export function registerApprovalRoutes(router: Router, ctx: AppContext): void {
  router.post("/api/v1/approvals", async (request) => {
    const identity = requireIdentity(request);
    const body = isRecord(request.body) ? request.body : {};
    const workspaceId = requireString(body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const now = request.now();
    const assigneeUserId = optionalString(body, "assigneeUserId");
    const assigneeRole = optionalString(body, "assigneeRole");
    const notifyValue = optionalString(body, "notify") ?? "none";
    if (!(NOTIFY_MODES as readonly string[]).includes(notifyValue)) {
      throw badRequest(`Field "notify" must be one of ${NOTIFY_MODES.join(", ")}`);
    }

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
        assigneeUserId,
        assigneeRole,
        notify: notifyValue as ApprovalNotify,
      },
      now,
    );

    // Delivery is recorded, never fatal: the approval exists either way.
    let recorded = row;
    if (row.notify === "email") {
      const outcome = await sendApprovalEmail({
        resend: request.config.resend,
        approval: row,
        recipients: recipientsFor(request, workspaceId, row.assigneeUserId, row.assigneeRole),
        now,
      });
      request.repo.recordApprovalNotify(row.id, outcome.status, outcome.reason);
      recorded = request.repo.approvalById(row.id) ?? row;
    }

    const approval = toApprovalDto(recorded, now);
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

  /**
   * Mobile-friendly pending queue: minimal fields, deep links, no tool input,
   * digest, signature or decision ticket. Same workspace auth as the full list.
   */
  router.get("/api/v1/approvals/pending", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const now = request.now();
    const rows = listApprovals(request.repo, workspaceId, { status: "pending" }, now);
    const approvals = rows.map((row) => toPendingApprovalView(row, now, request.config));
    return {
      body: { approvals, count: approvals.length, serverTime: now.toISOString() },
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
    const callerRole = requireWorkspaceRole(request, identity, existing.workspaceId, "approver");
    assertMayDecide(existing, identity, callerRole);

    const now = request.now();
    const idempotencyKey = idempotencyKeyOf(request);
    const keyHash = idempotencyKey ? sha256Hex(idempotencyKey) : null;

    // A replayed Idempotency-Key returns the exact prior response without
    // re-emitting events or re-applying an approved Avatar/relay action.
    if (keyHash) {
      const prior = idempotencyByKey(request.repo, existing.workspaceId, keyHash);
      if (prior) {
        if (prior.approvalId !== approvalId || prior.decision !== decision) {
          throw conflict("Idempotency-Key was already used for a different decision");
        }
        return {
          status: prior.statusCode,
          body: storedBody(prior.responseJson),
          headers: { "idempotency-replayed": "true" },
        };
      }
    }

    // A double decision with the same decision and caller returns the stored
    // prior result; a different decision or caller stays a 409 conflict.
    // Expired rows fall through so `decideApproval` can return the truthful 410.
    if (existing.status === "approved" || existing.status === "refused") {
      const requestedStatus = decision === "approve" ? "approved" : "refused";
      if (existing.status === requestedStatus && existing.decidedBy === identity.userId) {
        const prior = decisionResultByApproval(request.repo, existing.id);
        const responseBody = prior
          ? storedBody(prior.responseJson)
          : { approval: toApprovalDto(existing, now), applied: { applied: false, error: "not_replayed" } };
        if (keyHash) {
          saveDecisionIdempotency(request.repo, {
            workspaceId: existing.workspaceId,
            keyHash,
            approvalId,
            decision,
            statusCode: 200,
            responseJson: JSON.stringify(responseBody),
            createdAt: now.toISOString(),
          });
        }
        return {
          status: 200,
          body: responseBody,
          headers: { "idempotency-replayed": "true" },
        };
      }
      throw conflict(`Approval is already ${existing.status}`);
    }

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

    // Only an approved decision may touch an Avatar or a relay loop. Refusals
    // never call an applier; tools outside the applied families report that
    // they are not actionable here.
    let applied: CaptainApplyResult | RelayApplyResult;
    if (outcome.approval.status !== "approved") {
      applied = { applied: false, error: "not_approved" };
    } else if (outcome.approval.tool === "avatar.captain") {
      applied = applyApprovedCaptainAction(request.repo, outcome.approval, now.toISOString());
      publishApprovalEvent(request, "approval.applied", approval.workspaceId, {
        approvalId: approval.id,
        ...applied,
      });
    } else if (outcome.approval.tool === RELAY_APPROVAL_TOOL) {
      applied = applyApprovedRelayAction(request.repo, outcome.approval, now.toISOString());
      publishApprovalEvent(request, "approval.applied", approval.workspaceId, {
        approvalId: approval.id,
        ...applied,
      });
    } else {
      applied = { applied: false, error: "not_captain_action" };
    }
    const responseBody = { approval, applied };
    const responseJson = JSON.stringify(responseBody);
    const nowIso = now.toISOString();
    saveDecisionResult(request.repo, {
      approvalId,
      workspaceId: approval.workspaceId,
      decision,
      decidedBy: identity.userId,
      statusCode: 200,
      responseJson,
      createdAt: nowIso,
    });
    if (keyHash) {
      saveDecisionIdempotency(request.repo, {
        workspaceId: approval.workspaceId,
        keyHash,
        approvalId,
        decision,
        statusCode: 200,
        responseJson,
        createdAt: nowIso,
      });
    }
    return { body: responseBody };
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
