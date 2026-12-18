/**
 * Avatar-scoped durable memory routes. Registered from `routes.ts`; owned by
 * the Avatar memory worker.
 *
 * Every route first proves the caller can see the workspace, then proves the
 * Avatar belongs to that workspace (`404` otherwise). Reads need `viewer`;
 * writes need `approver` plus the session CSRF header.
 */

import type { Router } from "../http/router.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Identity } from "../types.ts";
import { memoryDto } from "../agents/routes.ts";
import {
  avatarMemoryTarget,
  createAvatarMemory,
  deleteAvatarMemory,
  listAvatarMemories,
  updateAvatarMemory,
  type AvatarMemoryTarget,
} from "./memory-store.ts";

function requireAvatarInWorkspace(
  ctx: RequestContext,
  identity: Identity,
  workspaceId: string,
  role: "viewer" | "approver",
): AvatarMemoryTarget {
  requireWorkspaceRole(ctx, identity, workspaceId, role);
  const avatar = avatarMemoryTarget(ctx.repo, workspaceId, ctx.params.aid as string);
  if (!avatar) throw notFound("Avatar not found");
  return avatar;
}

export function registerAvatarMemoryRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:wid/avatars/:aid/memories", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    const avatar = requireAvatarInWorkspace(ctx, identity, workspaceId, "viewer");
    const memories = listAvatarMemories(ctx.repo, workspaceId, avatar.id).map(memoryDto);
    return { body: { memories, count: memories.length } };
  });

  router.post("/api/v1/workspaces/:wid/avatars/:aid/memories", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    const avatar = requireAvatarInWorkspace(ctx, identity, workspaceId, "approver");
    const result = createAvatarMemory(ctx, workspaceId, avatar, ctx.body, identity.userId);
    return {
      status: 201,
      body: { memory: memoryDto(result.memory), created: result.created, traceId: result.traceId },
    };
  });

  router.patch("/api/v1/workspaces/:wid/avatars/:aid/memories/:mid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    const avatar = requireAvatarInWorkspace(ctx, identity, workspaceId, "approver");
    const memory = updateAvatarMemory(ctx, workspaceId, avatar.id, ctx.params.mid as string, ctx.body);
    if (!memory) throw notFound("Memory not found");
    return { body: { memory: memoryDto(memory) } };
  });

  router.delete("/api/v1/workspaces/:wid/avatars/:aid/memories/:mid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    const avatar = requireAvatarInWorkspace(ctx, identity, workspaceId, "approver");
    if (!deleteAvatarMemory(ctx.repo, workspaceId, avatar.id, ctx.params.mid as string)) {
      throw notFound("Memory not found");
    }
    return { body: { ok: true } };
  });
}
