/**
 * Worktree lanes: grouping sessions by worktree and ordering each branch's
 * pull request stack.
 *
 * The view groups sessions by worktree and shows what the sources actually
 * reported. Nothing is guessed: a session whose worktree is absent from the
 * worktree list still gets a lane, but that lane says its worktree was not
 * found; a branch checked out in two worktrees is flagged instead of being
 * merged into one lane; a pull request whose head branch is shared by two
 * worktrees is left unattached rather than being shown on both.
 *
 * Stack order is derived from the reported `baseRef`/`headRef` chain, bottom
 * (nearest the base) first. A cycle or duplicate head cannot be ordered and
 * is appended deterministically with `stackIncomplete: true`.
 */

import { normaliseSnapshot } from "./lanesNormalise";
import type {
  Lane,
  LaneBuild,
  LanePullRequestRecord,
  LaneSessionRecord,
  LaneSnapshot,
  LaneWorktreeRecord,
} from "./lanesTypes";

/**
 * Order a branch's pull requests bottom (nearest the base) first by following
 * the reported `baseRef` -> `headRef` chain. Deterministic when the report is
 * ambiguous: multiple roots are concatenated, and anything unreachable (a
 * cycle, or a duplicate head) is appended by number with `incomplete` true.
 */
export function orderPullRequestStack(
  records: LanePullRequestRecord[],
): { stack: LanePullRequestRecord[]; incomplete: boolean } {
  const byNumber = new Map<number, LanePullRequestRecord>();
  for (const record of records) {
    if (!byNumber.has(record.number)) byNumber.set(record.number, record);
  }
  const all = [...byNumber.values()].sort((a, b) => a.number - b.number);
  const heads = new Map<string, number>();
  for (const record of all) {
    if (record.headRef && !heads.has(record.headRef)) {
      heads.set(record.headRef, record.number);
    }
  }
  const roots = all.filter(
    (record) => !record.baseRef || !heads.has(record.baseRef),
  );
  const children = new Map<string, LanePullRequestRecord[]>();
  for (const record of all) {
    if (!record.baseRef) continue;
    const list = children.get(record.baseRef) ?? [];
    list.push(record);
    children.set(record.baseRef, list);
  }
  const used = new Set<number>();
  const stack: LanePullRequestRecord[] = [];
  for (const root of roots) {
    let cursor: LanePullRequestRecord | undefined = root;
    while (cursor && !used.has(cursor.number)) {
      used.add(cursor.number);
      stack.push(cursor);
      const next: LanePullRequestRecord | undefined = (
        cursor.headRef ? children.get(cursor.headRef) : undefined
      )
        ?.slice()
        .sort((a, b) => a.number - b.number)
        .find((child) => !used.has(child.number));
      cursor = next;
    }
  }
  const leftover = all.filter((record) => !used.has(record.number));
  return { stack: [...stack, ...leftover], incomplete: leftover.length > 0 };
}

function unattachedLane(key: string, workspacePath: string | null): Lane {
  return {
    key,
    worktreePath: null,
    workspacePath,
    branch: null,
    base: null,
    ahead: null,
    behind: null,
    detached: false,
    statusUnavailable: true,
    missingWorktree: false,
    unattached: true,
    conflicts: [],
    sessions: [],
    pullRequests: [],
    stackIncomplete: false,
    stackSource: "reported",
  };
}

function worktreeLane(
  path: string,
  record: LaneWorktreeRecord | undefined,
  conflicts: string[],
): Lane {
  return {
    key: path,
    worktreePath: path,
    workspacePath: null,
    branch: record?.branch ?? null,
    base: record?.base ?? null,
    ahead: record?.ahead ?? null,
    behind: record?.behind ?? null,
    detached: record?.detached === true,
    statusUnavailable: record ? !record.statusKnown : true,
    missingWorktree: !record,
    unattached: false,
    conflicts: [...conflicts],
    sessions: [],
    pullRequests: [],
    stackIncomplete: false,
    stackSource: "reported",
  };
}

/** Build the lanes a view renders. Pure: same snapshot, same lanes. */
export function buildLanes(snapshot: LaneSnapshot): LaneBuild {
  const {
    sessions,
    worktrees,
    worktreeConflicts,
    pullRequests,
    worktreeSource,
    discarded,
  } = normaliseSnapshot(snapshot);
  const byKey = new Map<string, Lane>();

  for (const session of sessions) {
    if (session.worktreePath) {
      let lane = byKey.get(session.worktreePath);
      if (!lane) {
        lane = worktreeLane(
          session.worktreePath,
          worktrees.get(session.worktreePath),
          worktreeConflicts.get(session.worktreePath) ?? [],
        );
        byKey.set(session.worktreePath, lane);
      }
      lane.sessions.push(session);
      continue;
    }
    // A session with no worktree is not a worktree lane: it says so.
    const key = `workspace:${session.workspacePath ?? "unknown"}`;
    let lane = byKey.get(key);
    if (!lane) {
      lane = unattachedLane(key, session.workspacePath);
      byKey.set(key, lane);
    }
    lane.sessions.push(session);
  }

  // Every reported worktree gets a lane, including ones with no sessions:
  // hiding them would imply the worktree does not exist.
  for (const [path, record] of worktrees) {
    if (byKey.has(path)) continue;
    byKey.set(
      path,
      worktreeLane(path, record, worktreeConflicts.get(path) ?? []),
    );
  }

  const lanes = [...byKey.values()];
  for (const lane of lanes) {
    lane.sessions.sort((a, b) => {
      const left = a.updatedAt ?? "";
      const right = b.updatedAt ?? "";
      if (left !== right) return right.localeCompare(left);
      return a.id.localeCompare(b.id);
    });
  }
  lanes.sort((a, b) => a.key.localeCompare(b.key));

  // Duplicated branch names: flag both lanes, never merge their sessions.
  const pathsByBranch = new Map<string, string[]>();
  for (const lane of lanes) {
    if (!lane.branch) continue;
    const paths = pathsByBranch.get(lane.branch) ?? [];
    paths.push(lane.worktreePath ?? lane.key);
    pathsByBranch.set(lane.branch, paths);
  }
  for (const [branch, paths] of pathsByBranch) {
    if (paths.length < 2) continue;
    for (const lane of lanes) {
      if (lane.branch !== branch) continue;
      lane.conflicts.push(
        `Branch ${branch} is checked out in ${paths.length} worktrees.`,
      );
    }
  }

  // Attach reported pull requests by head branch. A lane's stack is its
  // branch's PR plus every downstack PR reachable through reported baseRefs,
  // ordered bottom first. An ambiguous branch (two worktrees) is reported,
  // not attached to either.
  if (pullRequests === null) {
    for (const lane of lanes) lane.stackSource = "unavailable";
  } else {
    const lanesByBranch = new Map<string, Lane[]>();
    for (const lane of lanes) {
      if (!lane.branch) continue;
      const list = lanesByBranch.get(lane.branch) ?? [];
      list.push(lane);
      lanesByBranch.set(lane.branch, list);
    }
    const byHead = new Map<string, LanePullRequestRecord>();
    for (const record of pullRequests) {
      if (record.headRef && !byHead.has(record.headRef)) {
        byHead.set(record.headRef, record);
      }
    }
    for (const record of pullRequests) {
      const owners = record.headRef
        ? (lanesByBranch.get(record.headRef) ?? [])
        : [];
      if (owners.length > 1) {
        for (const owner of owners) {
          owner.conflicts.push(
            `Pull request #${record.number} is not attached: branch ${record.headRef} is checked out in ${owners.length} worktrees.`,
          );
        }
      }
    }
    for (const lane of lanes) {
      const owners = lane.branch ? (lanesByBranch.get(lane.branch) ?? []) : [];
      const top = lane.branch ? byHead.get(lane.branch) : undefined;
      if (owners.length !== 1 || !top) continue;
      const collected: LanePullRequestRecord[] = [];
      const used = new Set<number>();
      let cursor: LanePullRequestRecord | undefined = top;
      while (cursor && !used.has(cursor.number)) {
        used.add(cursor.number);
        collected.push(cursor);
        cursor = cursor.baseRef ? byHead.get(cursor.baseRef) : undefined;
      }
      // A duplicate head is part of the report even though it cannot be
      // chained; orderPullRequestStack appends it and marks the stack
      // incomplete instead of hiding one PR.
      for (const record of pullRequests) {
        if (record.headRef === lane.branch && !used.has(record.number)) {
          collected.push(record);
        }
      }
      const ordered = orderPullRequestStack(collected);
      lane.pullRequests = ordered.stack;
      lane.stackIncomplete = ordered.incomplete || cursor !== undefined;
    }
  }

  const conflicts = [...new Set(lanes.flatMap((lane) => lane.conflicts))];
  return { lanes, conflicts, worktreeSource, discarded };
}

/** The session a switch action should open: the most recently updated one. */
export function primarySession(lane: Lane): LaneSessionRecord | null {
  return lane.sessions[0] ?? null;
}
