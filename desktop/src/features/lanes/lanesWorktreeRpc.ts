/**
 * `git/worktree/list` client seam and fail-closed parser for the lanes view.
 *
 * The app server lists every registered worktree, including ones that have no
 * Dirgha session. Everything returned over RPC is parsed defensively: a
 * malformed envelope is `null` (unavailable/fallback), and an individual
 * malformed entry is dropped rather than rendered as fact. Missing or
 * mistyped fields become explicit unknowns, never coerced defaults.
 */

import type { ClientRuntime } from "../../rpc/contracts";
import { normalisePath } from "./lanesNormalise";
import type { LaneWorktreeRecord } from "./lanesTypes";

export interface LaneWorktreeQuery {
  workspacePath?: string;
  threadId?: string;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/**
 * Parse a `git/worktree/list` result. The envelope must carry a `worktrees`
 * array; any other shape returns `null` so the caller can fall back honestly.
 * Entries without a path are dropped instead of inventing a lane.
 */
export function parseWorktreeListResult(
  raw: unknown,
): LaneWorktreeRecord[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const list = (raw as { worktrees?: unknown }).worktrees;
  if (!Array.isArray(list)) return null;

  const worktrees: LaneWorktreeRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const path = normalisePath(record.path);
    if (!path) continue;
    worktrees.push({
      path,
      branch: text(record.branch),
      base: text(record.base) ?? text(record.baseBranch),
      ahead: count(record.ahead),
      behind: count(record.behind),
      detached: record.detached === true,
      statusKnown: true,
    });
  }
  return worktrees;
}

/** True when the server does not implement `git/worktree/list` at all. */
export function isUnavailableWorktreeRpc(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  const code = String(record.code ?? "");
  if (
    code === "-32601" ||
    code === "METHOD_NOT_FOUND" ||
    code === "UNSUPPORTED_METHOD" ||
    code === "NOT_IMPLEMENTED"
  ) {
    return true;
  }
  const message = typeof record.message === "string" ? record.message : "";
  return /method not found|unsupported_method/i.test(message);
}

export async function listRuntimeWorktrees(
  runtime: Pick<ClientRuntime, "request">,
  query: LaneWorktreeQuery,
): Promise<LaneWorktreeRecord[] | null> {
  const raw = await runtime.request(
    "git/worktree/list",
    query.workspacePath
      ? { workspacePath: query.workspacePath }
      : query.threadId
        ? { threadId: query.threadId }
        : {},
  );
  return parseWorktreeListResult(raw);
}
