/**
 * Review threads on a run and on one trace entry.
 *
 * A comment is a fact about who said what, when: the author and timestamp are
 * recorded from the resolved identity, never from the request body. Resolution
 * is a soft state change on the same row, like a resolved review thread.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import { ROLE_RANK, type RunCommentRow, type RunRecordRow } from "../types.ts";
import { commentView, traceEntrySeq, traceViewOf, type RunCommentView } from "./records.ts";

const BODY_MAX_LENGTH = 4000;
const TARGET_KINDS = ["run", "entry"] as const;

export function commentsOf(ctx: RequestContext, runId: string): RunCommentView[] {
  return ctx.repo
    .listRunComments(runId)
    .map((row) => commentView(row, ctx.repo.userById(row.authorUserId)?.email ?? ""));
}

function loadRun(ctx: RequestContext, runId: string, role: "viewer" | "approver" | "admin"): RunRecordRow {
  const run = ctx.repo.runRecordById(runId);
  if (!run) throw notFound("Run not found");
  requireWorkspaceRole(ctx, requireIdentity(ctx), run.workspaceId, role);
  return run;
}

export function registerRunCommentRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/runs/:id/comments", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const run = loadRun(ctx, ctx.params.id as string, "viewer");
    const body = isRecord(ctx.body) ? ctx.body : {};

    const targetKind = requireString(body, "targetKind");
    if (!(TARGET_KINDS as readonly string[]).includes(targetKind)) {
      throw badRequest('Field "targetKind" must be "run" or "entry"');
    }
    const text = requireString(body, "body", { maxLength: BODY_MAX_LENGTH });

    let targetId: string | null = null;
    if (targetKind === "entry") {
      targetId = requireString(body, "targetId", { maxLength: 40 });
      const seqs = traceEntrySeq(traceViewOf(run)?.document ?? null);
      if (!seqs.has(targetId)) {
        throw badRequest(`This run's trace has no entry with seq ${targetId}`);
      }
    }

    let replyTo: string | null = null;
    const requestedParent = optionalString(body, "replyTo");
    if (requestedParent) {
      const parent = ctx.repo.runCommentById(requestedParent);
      if (!parent || parent.runId !== run.id) {
        throw badRequest('Field "replyTo" must name a comment on this run');
      }
      replyTo = parent.id;
    }

    const row = ctx.repo.createRunComment({
      id: newId("cmt"),
      runId: run.id,
      workspaceId: run.workspaceId,
      targetKind: targetKind as RunCommentRow["targetKind"],
      targetId,
      replyTo,
      body: text,
      authorUserId: identity.userId,
      createdAt: ctx.now().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
    });
    return { status: 201, body: { comment: commentView(row, identity.email) } };
  });

  router.get("/api/v1/runs/:id/comments", async (ctx) => {
    const run = loadRun(ctx, ctx.params.id as string, "viewer");
    return { body: { comments: commentsOf(ctx, run.id) } };
  });

  router.post("/api/v1/comments/:id/resolve", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const commentId = ctx.params.id as string;
    const existing = ctx.repo.runCommentById(commentId);
    if (!existing) throw notFound("Comment not found");
    const role = requireWorkspaceRole(ctx, identity, existing.workspaceId, "viewer");
    if (existing.authorUserId !== identity.userId && ROLE_RANK[role] < ROLE_RANK.approver) {
      throw forbidden("Only the author or an approver may resolve a comment");
    }

    const row = existing.resolvedAt
      ? existing
      : (ctx.repo.resolveRunComment(existing.id, ctx.now().toISOString(), identity.userId) ?? existing);
    return { body: { comment: commentView(row, ctx.repo.userById(row.authorUserId)?.email ?? "") } };
  });
}
