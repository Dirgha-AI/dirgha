/**
 * Subagent lineage for a Session: the child Sessions a thread spawned, their
 * children, and their status. The app server records the link in
 * `Thread.parentThreadId`; a child names its own parent, so the tree is built
 * from the flat thread list.
 *
 * Anything the server can get wrong — a missing parent, a self-parent, a loop
 * — must still terminate: every walk carries its own seen-set.
 */

import type { Thread } from "../../generated/app-server";

export interface SubagentNode {
  thread: Thread;
  /** 1 for a direct child, 2 for a grandchild, ... */
  depth: number;
  children: SubagentNode[];
}

function byRecency(left: Thread, right: Thread): number {
  return (
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

/** The subagent tree below `parentId`, direct children first. */
export function subagentTree(
  threads: readonly Thread[],
  parentId: string,
): SubagentNode[] {
  const byParent = new Map<string, Thread[]>();
  for (const thread of threads) {
    const parent = thread.parentThreadId;
    if (typeof parent !== "string" || parent.length === 0) continue;
    if (parent === thread.id) continue;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(thread);
    byParent.set(parent, siblings);
  }

  const walk = (
    id: string,
    depth: number,
    seen: Set<string>,
  ): SubagentNode[] =>
    (byParent.get(id) ?? [])
      .filter((thread) => !seen.has(thread.id))
      .sort(byRecency)
      .map((thread) => {
        seen.add(thread.id);
        return {
          thread,
          depth,
          children: walk(thread.id, depth + 1, seen),
        };
      });

  return walk(parentId, 1, new Set([parentId]));
}

/** Flatten a subagent tree for rendering (pre-order, depth carried). */
export function flattenSubagentTree(nodes: readonly SubagentNode[]): SubagentNode[] {
  const out: SubagentNode[] = [];
  const visit = (node: SubagentNode) => {
    out.push(node);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return out;
}
