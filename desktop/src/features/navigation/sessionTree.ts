/**
 * Session lineage for the desktop sidebar.
 *
 * The app server stores each Session's parent in `Thread.parentThreadId`, so
 * the sidebar has to turn a flat list into a forest. Anything the server can
 * get wrong — a parent that is not in the list, a Session that names itself,
 * a loop — must still render every Session exactly once and must never walk
 * forever. Loops are indexed before any tree is built and every walk carries
 * its own guard, so bad lineage degrades to a root row instead of a hang.
 */

import type { Thread, ThreadStatus } from "../../generated/app-server";

/** How a Session's status reads in the tree: running, idle and error are the
 * three the sidebar badges; waiting is work held for the owner and archived
 * is history. */
export type SessionStatusTone =
  | "running"
  | "idle"
  | "error"
  | "waiting"
  | "archived";

export interface SessionNode {
  thread: Thread;
  children: SessionNode[];
  /** The parent link could not be honoured: the parent is missing, the
   * Session names itself, or it sits in a loop. Such a Session is a root. */
  detached: boolean;
}

export interface SessionRowView {
  thread: Thread;
  parentId: string | null;
  rootId: string;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  /** The query matched this Session's own title or workspace. */
  matched: boolean;
  detached: boolean;
  unread: boolean;
  /** Unread Sessions below this one, hidden while the row is collapsed. */
  unreadDescendants: number;
}

/** Indentation per level, and the share of the sidebar a deep branch may use. */
export const SESSION_TREE_INDENT_STEP = 14;
const INDENT_CAP_RATIO = 0.3;
const DEFAULT_INDENT_WIDTH = 360;

const STATUS_TONES: Record<ThreadStatus, SessionStatusTone> = {
  running: "running",
  waiting: "waiting",
  failed: "error",
  idle: "idle",
  archived: "archived",
};

const DEFAULT_STATUS_TONE: SessionStatusTone = "idle";

export function statusTone(status: ThreadStatus): SessionStatusTone {
  return STATUS_TONES[status] ?? DEFAULT_STATUS_TONE;
}

/**
 * A Session counts as unread only when a visit was recorded earlier than its
 * last update. With no recorded visit the sidebar says nothing: a first load
 * is not evidence of unread work, so the indicator fails closed rather than
 * marking every restored Session.
 */
export function isThreadUnread(
  thread: Thread,
  seenAt?: Readonly<Record<string, string>>,
): boolean {
  if (thread.status === "archived") return false;
  const seen = seenAt?.[thread.id];
  if (typeof seen !== "string" || seen.length === 0) return false;
  return thread.updatedAt > seen;
}

/** Title and workspace, the two things the search field promises to match. */
export function matchesThreadQuery(
  thread: Thread,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return `${thread.title}\n${thread.workspacePath}`
    .toLocaleLowerCase()
    .includes(normalizedQuery);
}

function byRecency(left: Thread, right: Thread): number {
  return (
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Ids that sit in a loop of parent links. Each walk memoises what it learned,
 * so a long chain is indexed once rather than per Session; the loop's members
 * become roots and the Sessions that merely lead into the loop stay attached
 * to it.
 */
export function cyclicThreadIds(threads: readonly Thread[]): Set<string> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const resolved = new Map<string, boolean>();
  for (const thread of threads) {
    if (resolved.has(thread.id)) continue;
    const path: string[] = [];
    const onPath = new Set<string>();
    let cursor: string | null = thread.id;
    let repeated: string | null = null;
    while (cursor !== null && !resolved.has(cursor)) {
      if (onPath.has(cursor)) {
        repeated = cursor;
        break;
      }
      onPath.add(cursor);
      path.push(cursor);
      const node = byId.get(cursor);
      const parent = node?.parentThreadId ?? null;
      cursor = parent !== null && byId.has(parent) ? parent : null;
    }
    if (repeated !== null) {
      for (const id of path.slice(path.indexOf(repeated))) {
        resolved.set(id, true);
      }
    }
    for (const id of path) {
      if (!resolved.has(id)) resolved.set(id, false);
    }
  }
  return new Set(
    [...resolved.entries()]
      .filter(([, cyclic]) => cyclic)
      .map(([id]) => id),
  );
}

/** Build the forest, newest roots and children first, each Session once. */
export function buildSessionForest(threads: readonly Thread[]): SessionNode[] {
  const byId = new Map<string, Thread>();
  for (const thread of threads) {
    if (!byId.has(thread.id)) byId.set(thread.id, thread);
  }
  const cyclic = cyclicThreadIds([...byId.values()]);
  const childrenByParent = new Map<string, Thread[]>();
  const roots: Thread[] = [];
  for (const thread of byId.values()) {
    const parentId = thread.parentThreadId;
    const attachable =
      typeof parentId === "string" &&
      parentId.length > 0 &&
      parentId !== thread.id &&
      byId.has(parentId) &&
      !cyclic.has(thread.id);
    if (attachable) {
      const siblings = childrenByParent.get(parentId) ?? [];
      siblings.push(thread);
      childrenByParent.set(parentId, siblings);
    } else {
      roots.push(thread);
    }
  }

  const placed = new Set<string>();
  const build = (thread: Thread): SessionNode => {
    placed.add(thread.id);
    const children = (childrenByParent.get(thread.id) ?? [])
      .filter((child) => !placed.has(child.id))
      .sort(byRecency)
      .map(build);
    return {
      thread,
      children,
      detached:
        thread.parentThreadId !== null &&
        !attachableParent(thread, byId, cyclic),
    };
  };

  return roots.sort(byRecency).map(build);
}

function attachableParent(
  thread: Thread,
  byId: ReadonlyMap<string, Thread>,
  cyclic: ReadonlySet<string>,
): boolean {
  const parentId = thread.parentThreadId;
  return (
    typeof parentId === "string" &&
    parentId.length > 0 &&
    parentId !== thread.id &&
    byId.has(parentId) &&
    !cyclic.has(thread.id)
  );
}

export interface FlattenSessionOptions {
  collapsed?: ReadonlySet<string>;
  query?: string;
  seenAt?: Readonly<Record<string, string>>;
}

/**
 * The rows a person can see, top to bottom. A collapsed branch hides its
 * children; a search reveals everything on a matching path so a hit is never
 * buried under a closed parent.
 */
export function flattenSessionForest(
  forest: readonly SessionNode[],
  options: FlattenSessionOptions = {},
): SessionRowView[] {
  const collapsed = options.collapsed ?? new Set<string>();
  const query = (options.query ?? "").trim().toLocaleLowerCase();
  const searching = query.length > 0;
  const rows: SessionRowView[] = [];
  const matchMemo = new Map<string, boolean>();
  const unreadMemo = new Map<string, number>();

  const subtreeMatches = (node: SessionNode, guard: Set<string>): boolean => {
    const cached = matchMemo.get(node.thread.id);
    if (cached !== undefined) return cached;
    if (guard.has(node.thread.id)) return false;
    guard.add(node.thread.id);
    let matched = matchesThreadQuery(node.thread, query);
    for (const child of node.children) {
      if (subtreeMatches(child, guard)) matched = true;
    }
    guard.delete(node.thread.id);
    matchMemo.set(node.thread.id, matched);
    return matched;
  };

  const subtreeUnread = (node: SessionNode, guard: Set<string>): number => {
    const cached = unreadMemo.get(node.thread.id);
    if (cached !== undefined) return cached;
    if (guard.has(node.thread.id)) return 0;
    guard.add(node.thread.id);
    let total = isThreadUnread(node.thread, options.seenAt) ? 1 : 0;
    for (const child of node.children) total += subtreeUnread(child, guard);
    guard.delete(node.thread.id);
    unreadMemo.set(node.thread.id, total);
    return total;
  };

  const emit = (
    node: SessionNode,
    depth: number,
    rootId: string,
    parentId: string | null,
    guard: Set<string>,
  ): void => {
    if (guard.has(node.thread.id)) return;
    // The subtree walks get their own guard: the emit guard already holds
    // this node, and passing it down would read that as a loop.
    if (searching && !subtreeMatches(node, new Set<string>())) return;
    guard.add(node.thread.id);
    const hasChildren = node.children.length > 0;
    const expanded =
      hasChildren && (searching || !collapsed.has(node.thread.id));
    const ownUnread = isThreadUnread(node.thread, options.seenAt);
    const unreadTotal = hasChildren
      ? subtreeUnread(node, new Set<string>())
      : ownUnread
        ? 1
        : 0;
    const unreadDescendants = Math.max(0, unreadTotal - (ownUnread ? 1 : 0));
    rows.push({
      thread: node.thread,
      parentId,
      rootId,
      depth,
      hasChildren,
      expanded,
      matched: !searching || matchesThreadQuery(node.thread, query),
      detached: node.detached,
      unread: ownUnread || (!expanded && unreadDescendants > 0),
      unreadDescendants,
    });
    if (expanded) {
      for (const child of [...node.children].sort((left, right) =>
        byRecency(left.thread, right.thread),
      )) {
        emit(child, depth + 1, rootId, node.thread.id, guard);
      }
    }
    guard.delete(node.thread.id);
  };

  for (const root of forest) {
    emit(root, 0, root.thread.id, null, new Set());
  }
  return rows;
}

/** Move the focused row without wrapping; unknown ids land on the first row. */
export function moveSessionFocus(
  rows: readonly SessionRowView[],
  currentId: string | null,
  delta: number,
): string | null {
  if (rows.length === 0) return null;
  const index = currentId
    ? rows.findIndex((row) => row.thread.id === currentId)
    : -1;
  if (index < 0) return rows[0].thread.id;
  const next = Math.min(rows.length - 1, Math.max(0, index + Math.trunc(delta)));
  return rows[next]?.thread.id ?? null;
}

/** The row of a visible parent, for ArrowLeft back out of a branch. */
export function parentSessionRowId(
  rows: readonly SessionRowView[],
  currentId: string,
): string | null {
  const current = rows.find((row) => row.thread.id === currentId);
  if (!current?.parentId) return null;
  const parent = rows.find((row) => row.thread.id === current.parentId);
  return parent?.thread.id ?? null;
}

/** Keep a deep branch from eating a narrow sidebar. */
export function sessionTreeIndent(
  depth: number,
  containerWidth: number = DEFAULT_INDENT_WIDTH,
): number {
  const safeDepth = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0;
  const safeWidth = Number.isFinite(containerWidth)
    ? Math.max(0, containerWidth)
    : DEFAULT_INDENT_WIDTH;
  const cap = Math.round(safeWidth * INDENT_CAP_RATIO);
  return Math.min(safeDepth * SESSION_TREE_INDENT_STEP, cap);
}

export interface VisibleRoots {
  roots: string[];
  hiddenCount: number;
}

/**
 * Roots shown before "Show more". The selected Session's root is pinned into
 * the preview, as the flat list did for the selected Session, so selecting
 * from search never scrolls the selection back out of view.
 */
export function selectVisibleRoots(
  rootIds: readonly string[],
  limit: number,
  pinnedRootId: string | null,
): VisibleRoots {
  if (!Number.isFinite(limit) || limit <= 0 || rootIds.length <= limit) {
    return { roots: [...rootIds], hiddenCount: 0 };
  }
  const cap = Math.max(1, Math.floor(limit));
  const roots = rootIds.slice(0, cap);
  if (
    pinnedRootId &&
    rootIds.includes(pinnedRootId) &&
    !roots.includes(pinnedRootId)
  ) {
    roots.splice(cap - 1, 1, pinnedRootId);
  }
  return { roots, hiddenCount: rootIds.length - roots.length };
}
