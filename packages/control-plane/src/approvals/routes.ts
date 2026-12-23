/**
 * S2 / canonical approvals over HTTP: intake, status-truthful listing, one
 * record read, decisions inside the window, idempotent double-decide,
 * cancellation, tamper verification, and the Server-Sent Events stream the
 * UI subscribes to.
 */

import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { ApiError, badRequest, gone, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { ROLE_RANK, type ApprovalNotify, type ApprovalRow, type ApprovalStatus, type CanonicalApprovalStatus, type Role } from "../types.ts";
import { applyApprovedCaptainAction, type CaptainApplyResult } from "../avatars/captain-apply.ts";
import { applyApprovedRelayAction, RELAY_APPROVAL_TOOL, type RelayApplyResult } from "../avatars/relay-apply.ts";
import {
  AVATAR_BUDGET_APPROVAL_TOOL,
  TEAM_BUDGET_APPROVAL_TOOL,
  applyApprovedBudgetAction,
  type BudgetApplyResult,
} from "../spend/apply.ts";
import { sendApprovalEmail } from "./notify.ts";
import { assertApprovalStepUp } from "./step-up.ts";
import {
  approvalStepUpLockoutError,
  createApprovalStepUpLockout,
  isApprovalStepUpProofFailure,
  type ApprovalStepUpLockout,
} from "./stepup-lockout.ts";
import { parseQuorumPayload } from "./quorum.ts";
import type { S2ApprovalTicket } from "./ticket.ts";
import {
  APPROVAL_KINDS,
  APPROVAL_RISK_LEVELS,
  assertMayDecide,
  cancelApproval,
  createApproval,
  decideApproval,
  listApprovals,
  publishApprovalEvent,
  toApprovalDto,
  verifyApprovals,
  type StepUpProof,
} from "./service.ts";

const APPROVAL_STATUSES: readonly string[] = [
  "pending",
  "approved",
  "refused",
  "denied",
  "expired",
  "expired_unowned",
  "cancelled",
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

/**
 * One serializer for every route response: a quorum record always carries its
 * current vote ledger, so its `version` is identical whichever endpoint (or
 * event) the client observed it through.
 */
function approvalDto(request: RequestContext, row: ApprovalRow, now: Date) {
  return toApprovalDto(row, now, row.quorumM != null ? request.repo.approvalVotes(row.id) : []);
}

function frame(event: { id: string; type: string; payload: unknown; createdAt: string; workspaceId: string }): string {
  return `event: dirgha\ndata: ${JSON.stringify(event)}\nid: ${event.id}\n\n`;
}

function parseStepUp(body: Record<string, unknown>): StepUpProof | null {
  const raw = body.stepUp;
  if (!isRecord(raw)) return null;
  const method = optionalString(raw, "method");
  const proof = optionalString(raw, "proof");
  if (!method || !proof) return null;
  return { method, proof };
}

/** The optional S2 ticket a quorum vote carries; shape is verified fail-closed later. */
function parseVoteTicket(body: Record<string, unknown>): S2ApprovalTicket | null {
  const raw = body.ticket;
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw badRequest('Field "ticket" must be an S2 approval ticket object');
  return raw as unknown as S2ApprovalTicket;
}

/**
 * The optional compare-and-set precondition. Absent/null keeps the historic
 * decide behaviour; a non-string or blank value is refused, never ignored.
 */
function parseBaseVersion(body: Record<string, unknown>): string | undefined {
  const raw = body.baseVersion;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw badRequest('Field "baseVersion" must be a non-empty string');
  }
  return raw;
}

function parseCreateStepUp(body: Record<string, unknown>): boolean | { required?: boolean; methods?: string[] } {
  const raw = body.stepUp;
  if (typeof raw === "boolean") return raw;
  if (isRecord(raw)) {
    const methods = Array.isArray(raw.methods)
      ? raw.methods.filter((m): m is string => typeof m === "string")
      : undefined;
    return { required: raw.required === true || methods !== undefined, ...(methods ? { methods } : {}) };
  }
  if (body.stepUpRequired === true) {
    const methods = Array.isArray(body.stepUpMethods)
      ? body.stepUpMethods.filter((m): m is string => typeof m === "string")
      : undefined;
    return { required: true, ...(methods ? { methods } : {}) };
  }
  return false;
}

export function registerApprovalRoutes(router: Router, ctx: AppContext): void {
  const stepUpLockout =
    ctx.approvalStepUpLockout ?? (ctx.approvalStepUpLockout = createApprovalStepUpLockout(ctx.config, ctx.repo));

  /** Set Retry-After and throw the shared 429 lockout error. */
  const throwLockout = (request: RequestContext, verdict: Parameters<typeof approvalStepUpLockoutError>[0]): never => {
    request.res.setHeader("retry-after", String(verdict.retryAfterSeconds));
    throw approvalStepUpLockoutError(verdict);
  };

  /** Count one genuine proof failure; throws 429 as soon as the limit is crossed. */
  const recordStepUpFailure = (
    request: RequestContext,
    lockout: ApprovalStepUpLockout,
    userId: string,
    nowMs: number,
  ): void => {
    const verdict = lockout.recordFailure(userId, nowMs);
    if (verdict.locked) throwLockout(request, verdict);
  };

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
    const resource = isRecord(body.resource) ? body.resource : {};
    const requester = isRecord(body.requester) ? body.requester : {};
    const kind = optionalString(body, "kind");
    if (kind && !(APPROVAL_KINDS as readonly string[]).includes(kind)) {
      throw badRequest(`Field "kind" must be one of ${APPROVAL_KINDS.join(", ")}`);
    }
    const quorumParsed = parseQuorumPayload(body.quorum);
    if (!quorumParsed.ok) throw badRequest(quorumParsed.error);
    const riskLevel = optionalString(body, "riskLevel");
    if (riskLevel && !(APPROVAL_RISK_LEVELS as readonly string[]).includes(riskLevel)) {
      throw badRequest(`Field "riskLevel" must be one of ${APPROVAL_RISK_LEVELS.join(", ")}`);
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
        kind,
        riskLevel,
        resourceSummary: optionalString(body, "resourceSummary") ?? optionalString(resource, "summary") ?? optionalString(body, "summary"),
        diffRef: optionalString(body, "diffRef") ?? optionalString(resource, "diffRef"),
        contextRef: optionalString(body, "contextRef") ?? optionalString(resource, "contextRef"),
        requesterKind: optionalString(requester, "kind") ?? optionalString(body, "requesterKind") ?? "user",
        requesterLabel: optionalString(requester, "label") ?? optionalString(body, "requesterLabel"),
        stepUp: parseCreateStepUp(body),
        quorum: quorumParsed.quorum,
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

    const approval = approvalDto(request, recorded, now);
    publishApprovalEvent(request, "approval.requested", workspaceId, approval);
    return { status: 201, body: { approval } };
  });

  router.get("/api/v1/approvals", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const statusParam = request.query.status?.trim();
    if (statusParam && !APPROVAL_STATUSES.includes(statusParam)) {
      throw badRequest(`Query parameter "status" must be one of ${APPROVAL_STATUSES.join(", ")}`);
    }
    const kindParam = request.query.kind?.trim();
    if (kindParam && !(APPROVAL_KINDS as readonly string[]).includes(kindParam)) {
      throw badRequest(`Query parameter "kind" must be one of ${APPROVAL_KINDS.join(", ")}`);
    }

    const now = request.now();
    const rows = listApprovals(
      request.repo,
      workspaceId,
      { status: statusParam as ApprovalStatus | CanonicalApprovalStatus | undefined, kind: kindParam },
      now,
    );
    return {
      body: {
        approvals: rows.map((row) => approvalDto(request, row, now)),
        serverTime: now.toISOString(),
      },
    };
  });

  router.get("/api/v1/approvals/verify", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return { body: verifyApprovals(request.repo, workspaceId) };
  });

  router.get("/api/v1/approvals/:id", async (request) => {
    const identity = requireIdentity(request);
    const approvalId = request.params.id as string;
    const existing = request.repo.approvalById(approvalId);
    if (!existing) throw notFound("Approval not found");
    requireWorkspaceRole(request, identity, existing.workspaceId, "viewer");
    const now = request.now();
    request.repo.expireApprovals(now.toISOString());
    const row = request.repo.approvalById(approvalId) ?? existing;
    return {
      body: {
        approval: approvalDto(request, row, now),
      },
    };
  });

  router.post("/api/v1/approvals/:id/decide", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const body = isRecord(request.body) ? request.body : {};
    const decisionRaw = requireString(body, "decision").toLowerCase();
    if (decisionRaw !== "approve" && decisionRaw !== "refuse" && decisionRaw !== "deny") {
      throw badRequest('Field "decision" must be "approve" or "deny"');
    }
    const decision: "approve" | "deny" = decisionRaw === "approve" ? "approve" : "deny";
    // Validated before any approval lookup or step-up work: a malformed
    // precondition is a 400, never silently ignored.
    const baseVersion = parseBaseVersion(body);

    const approvalId = request.params.id as string;
    const existing = request.repo.approvalById(approvalId);
    if (!existing) throw notFound("Approval not found");
    const callerRole = requireWorkspaceRole(request, identity, existing.workspaceId, "approver");
    assertMayDecide(existing, identity, callerRole);

    const now = request.now();
    const nowMs = now.getTime();
    // High-risk approvals require a recent session re-authentication. This is
    // separate from (and composes with) the per-request `stepUp` proof hook:
    // when a verifier is injected it must also accept the proof, and a missing
    // proof or a verifier error refuses the decision.
    const stepUp = parseStepUp(body);
    const ticket = parseVoteTicket(body);

    // Per-user approval step-up lockout: checked BEFORE any proof is verified
    // (including the injected verifier below), only for approve decisions. A
    // locked caller gets 429 even with a correct code; deny stays safe.
    if (decision === "approve") {
      const verdict = stepUpLockout.check(identity.userId, nowMs);
      if (verdict.locked) throwLockout(request, verdict);
    }

    let proofVerified = false;
    try {
      ({ proofVerified } = await assertApprovalStepUp({
        config: request.config,
        repo: request.repo,
        identity,
        approval: existing,
        decision,
        proof: stepUp,
        verifier: request.stepUpVerifier,
        now,
      }));
    } catch (error) {
      if (decision === "approve" && isApprovalStepUpProofFailure(error)) {
        recordStepUpFailure(request, stepUpLockout, identity.userId, nowMs);
      }
      throw error;
    }
    if (proofVerified) stepUpLockout.clear(identity.userId);

    let outcome: Awaited<ReturnType<typeof decideApproval>>;
    try {
      outcome = await decideApproval(
        request.repo,
        request.config,
        {
          approvalId,
          decision,
          note: optionalString(body, "note"),
          reason: optionalString(body, "reason") ?? optionalString(body, "note"),
          idempotencyKey: optionalString(body, "idempotencyKey"),
          stepUp,
          ticket,
          baseVersion,
          decidedBy: identity.userId,
        },
        now,
        {
          verifyStepUp: request.stepUpVerifier,
          stepUpAlreadyVerified: proofVerified,
          stepUpLockout,
        },
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        const details = error.details as { retryAfterSeconds?: unknown } | undefined;
        if (typeof details?.retryAfterSeconds === "number") {
          request.res.setHeader("retry-after", String(details.retryAfterSeconds));
        }
      }
      if (!(error instanceof ApiError) || error.code !== "approval_changed") throw error;
      // The mobile bridge reads `approval` at the top level of a 409 body, so
      // hoist the current DTO next to the stable error envelope instead of
      // leaving it buried in `error.details`.
      const current = request.repo.approvalById(approvalId);
      return {
        status: 409,
        body: {
          error: error.toJSON().error,
          ...(current
            ? {
                approval: approvalDto(request, current, now),
              }
            : {}),
        },
      };
    }

    if (outcome.kind === "expired") {
      const expired = approvalDto(request, outcome.approval, now);
      publishApprovalEvent(request, "approval.expired", expired.workspaceId, expired);
      throw gone("The approval window has expired", { approvalId, status: "expired" });
    }

    if (outcome.kind === "quorum_pending") {
      const pending = approvalDto(request, outcome.approval, now);
      if (!outcome.idempotent) publishApprovalEvent(request, "approval.vote_recorded", pending.workspaceId, pending);
      return { status: 202, body: { approval: pending, quorum: outcome.quorum, idempotent: outcome.idempotent } };
    }

    const approval = approvalDto(request, outcome.approval, now);
    if (outcome.idempotent) {
      return {
        body: {
          approval,
          applied: { applied: false, error: "idempotent_replay" },
          idempotent: true,
        },
      };
    }
    publishApprovalEvent(request, "approval.decided", approval.workspaceId, approval);

    // Only an approved decision may touch an Avatar or a relay loop. Refusals
    // never call an applier; tools outside the applied families report that
    // they are not actionable here.
    let applied: CaptainApplyResult | RelayApplyResult | BudgetApplyResult;
    if (outcome.approval.status !== "approved") {
      applied = { applied: false, error: "not_approved" };
    } else if (outcome.approval.tool === "avatar.captain") {
      applied = applyApprovedCaptainAction(request.repo, outcome.approval, now.toISOString());
      publishApprovalEvent(request, "approval.applied", approval.workspaceId, {
        approvalId: approval.id,
        ...applied,
      });
    } else if (outcome.approval.tool === RELAY_APPROVAL_TOOL) {
      applied = applyApprovedRelayAction(request.repo, outcome.approval, now.toISOString(), request.config);
      publishApprovalEvent(request, "approval.applied", approval.workspaceId, {
        approvalId: approval.id,
        ...applied,
      });
    } else if (
      outcome.approval.tool === AVATAR_BUDGET_APPROVAL_TOOL ||
      outcome.approval.tool === TEAM_BUDGET_APPROVAL_TOOL
    ) {
      applied = applyApprovedBudgetAction(request.repo, request.config, outcome.approval, now.toISOString());
      publishApprovalEvent(request, "approval.applied", approval.workspaceId, {
        approvalId: approval.id,
        ...applied,
      });
    } else {
      applied = { applied: false, error: "not_captain_action" };
    }
    return { body: { approval, applied, idempotent: false } };
  });

  router.post("/api/v1/approvals/:id/cancel", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const body = isRecord(request.body) ? request.body : {};
    const approvalId = request.params.id as string;
    const existing = request.repo.approvalById(approvalId);
    if (!existing) throw notFound("Approval not found");
    requireWorkspaceRole(request, identity, existing.workspaceId, "approver");

    const now = request.now();
    const outcome = cancelApproval(
      request.repo,
      {
        approvalId,
        cancelledBy: identity.userId,
        reason: optionalString(body, "reason") ?? optionalString(body, "note"),
        idempotencyKey: optionalString(body, "idempotencyKey"),
      },
      now,
    );
    if (outcome.kind === "expired") {
      const expired = approvalDto(request, outcome.approval, now);
      publishApprovalEvent(request, "approval.expired", expired.workspaceId, expired);
      throw gone("The approval window has expired", { approvalId, status: "expired" });
    }
    const approval = approvalDto(request, outcome.approval, now);
    if (!outcome.idempotent) {
      publishApprovalEvent(request, "approval.cancelled", approval.workspaceId, approval);
    }
    return { body: { approval, idempotent: outcome.idempotent } };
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
