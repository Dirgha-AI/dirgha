/**
 * Session tree.
 *
 * Sessions are not flat: subagent runs, branched sessions and compaction
 * children belong to the session that spawned them. The state index records
 * that link (`parentSessionId` + `kind`); this module turns the flat list
 * into a tree and renders it with box-drawing connectors for the CLI/TUI
 * session lists.
 *
 * Pure and UI-free so it can be unit-tested directly and reused by both the
 * Ink TUI and `dirgha state`.
 */

import { gatePersistedTextForRead } from "../context/memory-content-guard.js";
import { redactMemoryText } from "../context/memory-policy.js";

export type SessionKind = "root" | "subagent" | "branch" | "compaction";

/**
 * Minimal shape the tree needs. `StateEntry` in `state/index.ts` is a
 * structural superset, so callers can pass state entries directly without
 * this module importing the state index (no cycle).
 */
export interface SessionTreeEntry {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  title?: string;
  model?: string;
  parentSessionId?: string;
  kind?: SessionKind;
  checkpointIds?: string[];
  cronJobIds?: string[];
}

export interface SessionTreeNode {
  entry: SessionTreeEntry;
  children: SessionTreeNode[];
  depth: number;
}

function byStartAsc(a: SessionTreeEntry, b: SessionTreeEntry): number {
  const t = a.startedAt.localeCompare(b.startedAt);
  return t !== 0 ? t : a.sessionId.localeCompare(b.sessionId);
}

function byStartDesc(a: SessionTreeEntry, b: SessionTreeEntry): number {
  return -byStartAsc(a, b);
}

/**
 * Group entries under their parents.
 *
 * - A child whose parent is absent from `entries` is treated as a root.
 * - A parent link that would create a cycle is ignored (the child stays a
 *   root), so corrupt state can never hang the renderer.
 * - Roots are newest-first; siblings are oldest-first (chronological).
 */
export function buildSessionTree(
  entries: readonly SessionTreeEntry[],
): SessionTreeNode[] {
  const nodes = new Map<string, SessionTreeNode>();
  for (const entry of entries) {
    if (nodes.has(entry.sessionId)) continue;
    nodes.set(entry.sessionId, { entry, children: [], depth: 0 });
  }

  const roots: SessionTreeNode[] = [];
  for (const node of nodes.values()) {
    const parentId = node.entry.parentSessionId;
    const parent = parentId !== undefined ? nodes.get(parentId) : undefined;
    if (!parent || parent === node || createsCycle(node.entry.sessionId, parentId!, nodes)) {
      roots.push(node);
    } else {
      parent.children.push(node);
    }
  }

  const sortRecursive = (list: SessionTreeNode[], depth: number): void => {
    list.sort((a, b) => (depth === 0 ? byStartDesc(a.entry, b.entry) : byStartAsc(a.entry, b.entry)));
    for (const node of list) {
      node.depth = depth;
      sortRecursive(node.children, depth + 1);
    }
  };
  sortRecursive(roots, 0);
  return roots;
}

function createsCycle(
  childId: string,
  parentId: string,
  nodes: ReadonlyMap<string, SessionTreeNode>,
): boolean {
  let cursor: string | undefined = parentId;
  const seen = new Set<string>();
  while (cursor !== undefined && !seen.has(cursor)) {
    if (cursor === childId) return true;
    seen.add(cursor);
    cursor = nodes.get(cursor)?.entry.parentSessionId;
  }
  return false;
}

/** Depth-first entries in display order (parent before children). */
export function flattenSessionTree(
  nodes: readonly SessionTreeNode[],
): SessionTreeEntry[] {
  const out: SessionTreeEntry[] = [];
  const walk = (list: readonly SessionTreeNode[]): void => {
    for (const node of list) {
      out.push(node.entry);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** Keep at most `limit` root sessions, with all their descendants. */
export function limitSessionTree(
  nodes: readonly SessionTreeNode[],
  limit: number,
): SessionTreeNode[] {
  if (limit <= 0) return [];
  return nodes.slice(0, limit);
}

export interface RenderSessionOptions {
  /** Show model / checkpoint-ish metadata (default false). */
  detail?: boolean;
}

function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

function stamp(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

export function formatSessionLine(
  entry: SessionTreeEntry,
  opts: RenderSessionOptions = {},
): string {
  const status = entry.endedAt ? "done" : "active";
  const kind = entry.kind && entry.kind !== "root" ? ` [${entry.kind}]` : "";
  // Titles are display text from a persisted index; gate the redacted form and
  // omit a withheld title rather than printing poisoned content.
  const gatedTitle = entry.title
    ? gatePersistedTextForRead(
        redactMemoryText(entry.title),
        "session tree title",
      )
    : null;
  const title = gatedTitle ? `  ${gatedTitle}` : "";
  const model = opts.detail && entry.model ? `  [${entry.model}]` : "";
  const ckpt =
    opts.detail && entry.checkpointIds && entry.checkpointIds.length > 0
      ? `  ckpt:${entry.checkpointIds.length}`
      : "";
  const cron =
    opts.detail && entry.cronJobIds && entry.cronJobIds.length > 0
      ? `  cron:${entry.cronJobIds.length}`
      : "";
  return `${shortId(entry.sessionId)}  ${stamp(entry.startedAt)}  ${status}${kind}${title}${model}${ckpt}${cron}`;
}

/** Render the tree as lines, one session per line. */
export function renderSessionTree(
  nodes: readonly SessionTreeNode[],
  opts: RenderSessionOptions = {},
): string[] {
  const lines: string[] = [];
  const walk = (
    list: readonly SessionTreeNode[],
    prefix: string,
    isRoot: boolean,
  ): void => {
    list.forEach((node, i) => {
      const last = i === list.length - 1;
      const connector = isRoot ? "" : `${prefix}${last ? "└─ " : "├─ "}`;
      lines.push(`${connector}${formatSessionLine(node.entry, opts)}`);
      const childPrefix = isRoot ? "" : `${prefix}${last ? "   " : "│  "}`;
      walk(node.children, childPrefix, false);
    });
  };
  walk(nodes, "", true);
  return lines;
}
