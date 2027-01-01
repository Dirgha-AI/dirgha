/**
 * Workspace signing-key lifecycle: list versions, rotate, revoke.
 *
 * Rotation retires the active key and mints a new one; receipts signed by the
 * retired key keep verifying while new writes use the new fingerprint.
 * Revocation is only allowed for a retired key, so a workspace can never be
 * left without an active signer by accident.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { notFound } from "../http/errors.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import {
  listWorkspaceKeyVersions,
  revokeWorkspaceKey,
  rotateWorkspaceKey,
} from "../policies/keys.ts";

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

export function registerKeyRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:workspaceId/keys", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const versions = listWorkspaceKeyVersions(request.repo, workspaceId, request.config);
    const active = versions.find((version) => version.status === "active") ?? null;
    return { body: { active, versions } };
  });

  router.post("/api/v1/workspaces/:workspaceId/keys/rotate", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const result = rotateWorkspaceKey(request.repo, request.config, workspaceId, request.now());
    emit(request, workspaceId, "keys.rotated", {
      workspaceId,
      rotated: result.rotated,
      activeKeyId: result.active.id,
      activeFingerprint: result.active.keyFingerprint,
      activeVersion: result.active.version,
      retiredKeyId: result.retired?.id ?? null,
      retiredFingerprint: result.retired?.keyFingerprint ?? null,
      actorUserId: identity.userId,
    });
    return { body: result };
  });

  router.post("/api/v1/workspaces/:workspaceId/keys/:keyId/revoke", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const keyId = request.params.keyId as string;
    const result = revokeWorkspaceKey(request.repo, workspaceId, keyId, request.now());
    if (!result.version) throw notFound("No key version with that id or fingerprint in this workspace");
    if (result.revoked) {
      emit(request, workspaceId, "keys.revoked", {
        workspaceId,
        keyId: result.version.id,
        keyFingerprint: result.version.keyFingerprint,
        version: result.version.version,
        actorUserId: identity.userId,
      });
    }
    return { body: result };
  });
}
