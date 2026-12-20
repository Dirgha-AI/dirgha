/**
 * Defensive normalisation of what a lanes client reported.
 *
 * Records that cannot be rendered as fact are dropped and counted, never
 * invented. Paths are compared with one separator and no trailing slashes so
 * `D:\repo\wt` and `D:/repo/wt/` are the same worktree; a second record for
 * one path is merged, and a disagreement becomes a conflict string rather
 * than a silent pick. Pull request links are http(s) only.
 */

import type {
  LanePullRequestRecord,
  LanePullRequestState,
  LaneReviewState,
  LaneSessionRecord,
  LaneSnapshot,
  LaneWorktreeRecord,
  LaneWorktreeSource,
} from "./lanesTypes";

export interface NormalisedLanes {
  sessions: LaneSessionRecord[];
  worktrees: Map<string, LaneWorktreeRecord>;
  worktreeConflicts: Map<string, string[]>;
  pullRequests: LanePullRequestRecord[] | null;
  worktreeSource: LaneWorktreeSource;
  discarded: number;
}

export function normalisePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function reviewState(value: unknown): LaneReviewState {
  switch (text(value).toUpperCase().replaceAll("_", "-")) {
    case "APPROVED":
      return "approved";
    case "CHANGES-REQUESTED":
    case "CHANGES REQUESTED":
      return "changes-requested";
    case "REVIEW-REQUIRED":
    case "REVIEW REQUIRED":
    case "PENDING":
      return "review-required";
    case "DRAFT":
      return "draft";
    default:
      return "unknown";
  }
}

function pullRequestState(value: unknown): LanePullRequestState {
  switch (text(value).toUpperCase()) {
    case "OPEN":
      return "open";
    case "DRAFT":
      return "draft";
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      return "unknown";
  }
}

/** Only http(s) links are rendered; anything else is reported as no link. */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function normaliseSessions(raw: unknown, state: NormalisedLanes): void {
  for (const record of Array.isArray(raw) ? raw : []) {
    const id = text((record as { id?: unknown })?.id);
    if (!id) {
      state.discarded += 1;
      continue;
    }
    state.sessions.push({
      id,
      title: text((record as { title?: unknown }).title) || "Untitled session",
      status: text((record as { status?: unknown }).status) || "unknown",
      worktreePath: normalisePath(
        (record as { worktreePath?: unknown }).worktreePath,
      ),
      workspacePath: normalisePath(
        (record as { workspacePath?: unknown }).workspacePath,
      ),
      updatedAt: text((record as { updatedAt?: unknown }).updatedAt) || null,
    });
  }
}

function normaliseWorktree(raw: LaneWorktreeRecord): LaneWorktreeRecord {
  const known = raw.statusKnown !== false;
  return {
    path: normalisePath(raw.path) as string,
    branch: known ? text(raw.branch) || null : null,
    base: known ? text(raw.base) || null : null,
    ahead: known ? count(raw.ahead) : null,
    behind: known ? count(raw.behind) : null,
    detached: raw.detached === true,
    statusKnown: known,
  };
}

function mergeWorktree(
  existing: LaneWorktreeRecord,
  incoming: LaneWorktreeRecord,
  conflicts: string[],
): void {
  if (existing.branch && incoming.branch && existing.branch !== incoming.branch) {
    conflicts.push(
      `Two worktree records name ${existing.path} with different branches (${existing.branch}, ${incoming.branch}).`,
    );
    existing.branch = null;
  } else if (!existing.branch) {
    existing.branch = incoming.branch;
  }
  if (existing.base && incoming.base && existing.base !== incoming.base) {
    conflicts.push(
      `Two worktree records name ${existing.path} with different base branches (${existing.base}, ${incoming.base}).`,
    );
    existing.base = null;
  } else if (!existing.base) {
    existing.base = incoming.base;
  }
  existing.statusKnown = existing.statusKnown && incoming.statusKnown;
  existing.detached = existing.detached && incoming.detached;
  existing.ahead ??= incoming.ahead;
  existing.behind ??= incoming.behind;
}

function normaliseWorktrees(raw: unknown, state: NormalisedLanes): void {
  for (const record of Array.isArray(raw) ? raw : []) {
    const path = normalisePath((record as { path?: unknown })?.path);
    if (!path) {
      state.discarded += 1;
      continue;
    }
    const incoming = normaliseWorktree(record as LaneWorktreeRecord);
    const existing = state.worktrees.get(path);
    if (!existing) {
      state.worktrees.set(path, incoming);
      continue;
    }
    const conflicts = state.worktreeConflicts.get(path) ?? [];
    mergeWorktree(existing, incoming, conflicts);
    state.worktreeConflicts.set(path, conflicts);
  }
}

function normalisePullRequests(raw: unknown, state: NormalisedLanes): void {
  if (raw === null || raw === undefined) return;
  if (!Array.isArray(raw)) {
    state.discarded += 1;
    return;
  }
  state.pullRequests = [];
  for (const record of raw) {
    const number = count((record as { number?: unknown })?.number);
    if (number === null) {
      state.discarded += 1;
      continue;
    }
    state.pullRequests.push({
      number,
      title:
        text((record as { title?: unknown }).title) ||
        `Pull request #${number}`,
      url: safeHttpUrl((record as { url?: unknown }).url),
      state: pullRequestState((record as { state?: unknown }).state),
      review: reviewState((record as { review?: unknown }).review),
      headRef: text((record as { headRef?: unknown }).headRef) || null,
      baseRef: text((record as { baseRef?: unknown }).baseRef) || null,
    });
  }
}

/** Normalise one snapshot. Never throws on a malformed record. */
export function normaliseSnapshot(snapshot: LaneSnapshot): NormalisedLanes {
  const state: NormalisedLanes = {
    sessions: [],
    worktrees: new Map(),
    worktreeConflicts: new Map(),
    pullRequests: null,
    worktreeSource: snapshot?.worktreeSource ?? "rpc",
    discarded: 0,
  };
  normaliseSessions(snapshot?.sessions, state);
  normaliseWorktrees(snapshot?.worktrees, state);
  normalisePullRequests(snapshot?.pullRequests, state);
  return state;
}
