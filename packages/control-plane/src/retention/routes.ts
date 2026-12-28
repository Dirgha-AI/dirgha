/**
 * Workspace retention administration: policy, legal hold, dry-run preview,
 * explicit purge and the deletion-receipt evidence view.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import {
  DEFAULT_WORKSPACE_RETENTION,
  RetentionPolicyError,
  resolveWorkspaceRetentionPolicy,
  setWorkspaceLegalHold,
  setWorkspaceRetentionPolicy,
} from "./policy.ts";
import {
  deletionReceiptDto,
  previewWorkspacePurge,
  runWorkspacePurge,
  verifyDeletionReceipt,
  verifyDeletionReceiptChain,
} from "./purge.ts";

function emit(request: RequestContext, workspaceId: string, type: string, payload: unknown): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: request.now().toISOString(),
  };
  request.repo.appendEvent({ ...event, payloadJson: JSON.stringify(payload) });
  request.events.publish(event);
}

export function registerRetentionRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:workspaceId/retention", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const policy = resolveWorkspaceRetentionPolicy(request.repo, workspaceId);
    const preview = previewWorkspacePurge(request.repo, workspaceId, request.now(), policy);
    return {
      body: {
        policy,
        defaults: DEFAULT_WORKSPACE_RETENTION,
        preview: {
          cutoffs: preview.cutoffs,
          counts: preview.counts,
          totalEligible: preview.totalEligible,
        },
      },
    };
  });

  router.put("/api/v1/workspaces/:workspaceId/retention", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    let policy;
    try {
      policy = setWorkspaceRetentionPolicy(request.repo, workspaceId, request.body, identity.userId, request.now());
    } catch (error) {
      if (error instanceof RetentionPolicyError) throw badRequest(error.message);
      throw error;
    }
    emit(request, workspaceId, "retention.policy_updated", {
      workspaceId,
      policy: {
        traceRetentionDays: policy.traceRetentionDays,
        evidenceRetentionDays: policy.evidenceRetentionDays,
        runRetentionDays: policy.runRetentionDays,
        scanRetentionDays: policy.scanRetentionDays,
        desktopRetentionDays: policy.desktopRetentionDays,
        backupRetentionDays: policy.backupRetentionDays,
      },
      actorUserId: identity.userId,
    });
    return { body: { policy } };
  });

  router.post("/api/v1/workspaces/:workspaceId/retention/legal-hold", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const body = isRecord(request.body) ? request.body : {};
    let policy;
    try {
      policy = setWorkspaceLegalHold(
        request.repo,
        workspaceId,
        { active: body.active as boolean, reason: typeof body.reason === "string" ? body.reason : null },
        identity.userId,
        request.now(),
      );
    } catch (error) {
      if (error instanceof RetentionPolicyError) throw badRequest(error.message);
      throw error;
    }
    emit(request, workspaceId, "retention.legal_hold", {
      workspaceId,
      active: policy.legalHold,
      reason: policy.legalHoldReason,
      actorUserId: identity.userId,
    });
    return { body: { policy } };
  });

  // Read-only preview: no CSRF by design (it deletes nothing and writes nothing).
  router.post("/api/v1/workspaces/:workspaceId/retention/preview", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const preview = previewWorkspacePurge(request.repo, workspaceId, request.now());
    return { body: { preview } };
  });

  router.post("/api/v1/workspaces/:workspaceId/retention/purge", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const body = isRecord(request.body) ? request.body : {};
    // A destructive endpoint refuses ambiguous input: only a real boolean
    // `true` is a dry run, and any other type is a 400 rather than a purge.
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
      throw badRequest('Field "dryRun" must be a boolean');
    }
    if (body.source !== undefined && body.source !== "primary" && body.source !== "restored_backup") {
      throw badRequest('Field "source" must be "primary" or "restored_backup"');
    }
    if (body.vacuum !== undefined && typeof body.vacuum !== "boolean") {
      throw badRequest('Field "vacuum" must be a boolean');
    }
    const dryRun = body.dryRun === true;
    const source = body.source === "restored_backup" ? "restored_backup" : "primary";
    const result = runWorkspacePurge(request.repo, request.config, workspaceId, {
      now: request.now(),
      actor: identity.userId,
      dryRun,
      source,
      vacuum: body.vacuum === true,
      publish: (event) => request.events.publish(event),
    });
    return { body: result };
  });

  router.get("/api/v1/workspaces/:workspaceId/retention/receipts", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const receipts = request.repo.listDeletionReceipts(workspaceId).map((row) => ({
      receipt: deletionReceiptDto(row),
      verification: verifyDeletionReceipt(request.repo, row),
    }));
    const chain = verifyDeletionReceiptChain(request.repo, workspaceId);
    return { body: { receipts, chain } };
  });

  router.get("/api/v1/workspaces/:workspaceId/retention/receipts/:receiptId", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const row = request.repo.deletionReceiptById(workspaceId, request.params.receiptId as string);
    if (!row) throw notFound("No deletion receipt with that id in this workspace");
    return {
      body: {
        receipt: deletionReceiptDto(row),
        verification: verifyDeletionReceipt(request.repo, row),
      },
    };
  });
}
