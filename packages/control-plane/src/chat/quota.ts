/**
 * Persisted free-tier hosted-message quota.
 *
 * Ten hosted messages, total, per user — stored in SQLite so a restart or a
 * new hour cannot reset it. BYOK keys, local Ollama and paid workspaces are
 * exempt and never consume a token.
 */

import type { AppContext } from "../http/context.ts";
import type { WorkspacePlanRow } from "../types.ts";

export const FREE_HOSTED_LIMIT = 10;

export interface QuotaView {
  used: number;
  limit: number;
  remaining: number;
  paid: boolean;
  plan: string;
}

/**
 * Whether this workspace pays. `plan` lets a caller that already read the row
 * pass it in: one turn used to look the same row up four times, and the row
 * cannot change inside a turn. The quota *decision* is never cached.
 */
export function isPaidWorkspace(
  ctx: AppContext,
  workspaceId: string,
  plan: WorkspacePlanRow = ctx.repo.ensureWorkspacePlan(workspaceId, ctx.now().toISOString()),
): boolean {
  if (plan.status !== "active") return false;
  // A lapsed term is not an entitlement, even if this row was read before it lapsed.
  if (plan.expiresAt !== null && plan.expiresAt <= ctx.now().toISOString()) return false;
  const name = (plan.plan || "community").toLowerCase();
  return !["community", "free", "free-trial", "trial"].includes(name);
}

export function quotaView(
  ctx: AppContext,
  userId: string,
  workspaceId: string,
  plan: WorkspacePlanRow = ctx.repo.ensureWorkspacePlan(workspaceId, ctx.now().toISOString()),
): QuotaView {
  const paid = isPaidWorkspace(ctx, workspaceId, plan);
  const row = ctx.repo.db
    .prepare("SELECT count FROM hosted_message_usage WHERE user_id = ?")
    .get(userId) as { count?: number } | undefined;
  const used = paid ? 0 : Number(row?.count ?? 0);
  return {
    used,
    limit: FREE_HOSTED_LIMIT,
    remaining: paid ? FREE_HOSTED_LIMIT : Math.max(0, FREE_HOSTED_LIMIT - used),
    paid,
    plan: plan.plan || "community",
  };
}

export interface QuotaDecision {
  ok: boolean;
  quota: QuotaView;
  body?: Record<string, unknown>;
}

/** Atomically check and consume one hosted message. Never throws at the cap. */
export function consumeHostedMessage(
  ctx: AppContext,
  userId: string,
  workspaceId: string,
  requestId?: string,
  plan: WorkspacePlanRow = ctx.repo.ensureWorkspacePlan(workspaceId, ctx.now().toISOString()),
): QuotaDecision {
  if (isPaidWorkspace(ctx, workspaceId, plan)) {
    const quota = quotaView(ctx, userId, workspaceId, plan);
    return { ok: true, quota };
  }

  const db = ctx.repo.db;
  db.exec("BEGIN IMMEDIATE");
  let blocked = false;
  try {
    const row = db
      .prepare("SELECT count FROM hosted_message_usage WHERE user_id = ?")
      .get(userId) as { count?: number } | undefined;
    const used = Number(row?.count ?? 0);
    if (used >= FREE_HOSTED_LIMIT) {
      blocked = true;
    } else {
      db.prepare(
        `INSERT INTO hosted_message_usage (user_id, count, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT(user_id) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
      ).run(userId, ctx.now().toISOString());
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // transaction was already closed
    }
    throw error;
  }
  const quota = quotaView(ctx, userId, workspaceId, plan);
  if (blocked) return { ok: false, quota, body: freeLimitBody(quota, requestId) };
  return { ok: true, quota };
}

export function freeLimitBody(quota: QuotaView, requestId?: string) {
  const message =
    "Free hosted limit reached (10/10 messages). Upgrade your workspace in Billing, connect your own API key / local Ollama, or self-host free under Apache-2.0.";
  return {
    // `error` is the original string field; `error.code` is added for typed
    // clients. Both are kept so no existing client breaks.
    error: "free_limit_reached",
    used: quota.used,
    limit: FREE_HOSTED_LIMIT,
    message,
    code: "free_limit_reached",
    retryable: false,
    ...(requestId ? { requestId } : {}),
  };
}
