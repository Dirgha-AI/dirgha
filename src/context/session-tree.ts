/**
 * Session tree: a lineage view over the append-only JSONL session store.
 *
 * Lineage lives in the log itself. A forked/branched child records a
 * `branch` entry whose `parentId` names the parent. The parent log also
 * receives a marker `branch` entry whose `parentId` is the parent itself;
 * self-referential entries are ignored, so a session's parent is the
 * `parentId` of its last non-self branch entry. Sessions with no such
 * entry (including clones, which copy a transcript without a parent link)
 * are roots.
 *
 * Missing parents and malformed lineage never break the view: a session
 * whose parent file is gone is shown at the root with an `orphan` flag,
 * and a parent cycle is cut deterministically and flagged `cycle`.
 *
 * Ordering is deterministic: siblings sort by creation time, then id.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { UsageTotal } from "../kernel/types.js";
import { streamJsonl, type SessionStore } from "./session.js";
import { gatePersistedTextForRead } from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

export interface SessionTreeMeta {
  id: string;
  title: string | null;
  parentId: string | null;
  branchName: string | null;
  createdAt: string;
  updatedAt: string;
  entryCount: number;
  messageCount: number;
  usage: UsageTotal;
  /** Parent id recorded but no such session file exists. */
  orphan: boolean;
  /** Session participates in a parent cycle that was cut. */
  cycle: boolean;
}

export interface SessionTreeNode extends SessionTreeMeta {
  depth: number;
  children: SessionTreeNode[];
}

export interface SessionForest {
  roots: SessionTreeNode[];
  byId: Map<string, SessionTreeNode>;
  /** Every node in deterministic pre-order (roots then descendants). */
  nodes: SessionTreeNode[];
}

export type SessionStatus = "empty" | "active" | "idle" | "stale";

const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const IDLE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function emptyUsage(): UsageTotal {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
}

/** Gate a display-only session label; `null` means "withheld or absent". */
function gateSessionLabel(label: string | null, surface: string): string | null {
  if (label === null) return null;
  return gatePersistedTextForRead(redactMemoryText(label), surface);
}

/** Load every session in the store and build the lineage forest. */
export async function loadSessionForest(store: SessionStore): Promise<SessionForest> {
  const ids = await store.list();
  const metas: SessionTreeMeta[] = [];

  for (const id of ids) {
    const path = join(store.directory, `${id}.jsonl`);
    const info = await stat(path).catch(() => undefined);

    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let title: string | null = null;
    let parentId: string | null = null;
    let branchName: string | null = null;
    let entryCount = 0;
    let messageCount = 0;
    const usage = emptyUsage();

    await streamJsonl(path, (entry) => {
      entryCount += 1;
      if (createdAt === undefined) createdAt = entry.ts;
      updatedAt = entry.ts;
      switch (entry.type) {
        case "title":
          title = entry.title;
          break;
        case "branch":
          // The parent also gets a self-referential marker; only the
          // child's own link (parentId !== this id) is lineage.
          if (entry.parentId !== id) {
            parentId = entry.parentId;
            branchName = entry.name;
          }
          break;
        case "system":
          // Sub-agent sessions record their parent in a `parent_session`
          // system entry rather than a branch marker.
          if (entry.event === "parent_session") {
            const link = entry.data?.parentId;
            if (typeof link === "string" && link.length > 0 && link !== id) {
              parentId = link;
            }
          }
          break;
        case "message":
          messageCount += 1;
          break;
        case "usage":
          usage.inputTokens += entry.usage.inputTokens ?? 0;
          usage.outputTokens += entry.usage.outputTokens ?? 0;
          usage.cachedTokens += entry.usage.cachedTokens ?? 0;
          usage.costUsd += entry.usage.costUsd ?? 0;
          break;
        default:
          break;
      }
    }).catch(() => undefined);

    const fallback = info?.mtime.toISOString() ?? new Date(0).toISOString();
    metas.push({
      id,
      // Titles/branch names are display text; the raw JSONL stream is a
      // low-level parser, so the display gate runs here.
      title: gateSessionLabel(title, "session tree title"),
      parentId,
      branchName: gateSessionLabel(branchName, "session tree branch"),
      createdAt: createdAt ?? fallback,
      updatedAt: updatedAt ?? fallback,
      entryCount,
      messageCount,
      usage,
      orphan: false,
      cycle: false,
    });
  }

  return buildSessionForest(metas);
}

/** Pure forest builder (no filesystem) so lineage handling is testable. */
export function buildSessionForest(metas: readonly SessionTreeMeta[]): SessionForest {
  const byId = new Map<string, SessionTreeNode>();
  for (const meta of metas) {
    byId.set(meta.id, {
      ...meta,
      usage: { ...meta.usage },
      depth: 0,
      children: [],
    });
  }

  // Resolve one parent per session. Missing parents stay recorded on the
  // node (for display) but the node is attached at the root as an orphan.
  const parentOf = new Map<string, string | null>();
  for (const meta of metas) {
    const parent = meta.parentId;
    const node = byId.get(meta.id)!;
    if (parent && parent !== meta.id && byId.has(parent)) {
      parentOf.set(meta.id, parent);
    } else {
      parentOf.set(meta.id, null);
      if (parent && parent !== meta.id) node.orphan = true;
    }
  }

  // Cut cycles deterministically (ids sorted so the cut point is stable).
  for (const startId of [...byId.keys()].sort()) {
    const chain: string[] = [];
    const position = new Map<string, number>();
    let current: string | undefined = startId;
    while (current !== undefined && !position.has(current)) {
      position.set(current, chain.length);
      chain.push(current);
      current = parentOf.get(current) ?? undefined;
    }
    if (current !== undefined && position.has(current)) {
      for (let i = position.get(current)!; i < chain.length; i += 1) {
        byId.get(chain[i]!)!.cycle = true;
      }
      parentOf.set(chain[chain.length - 1]!, null);
    }
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const parent = parentOf.get(node.id);
    if (parent) byId.get(parent)!.children.push(node);
    else roots.push(node);
  }

  const compare = (a: SessionTreeMeta, b: SessionTreeMeta): number => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    const va = Number.isFinite(ta);
    const vb = Number.isFinite(tb);
    if (va && vb && ta !== tb) return ta - tb;
    if (va !== vb) return va ? -1 : 1;
    return a.id.localeCompare(b.id);
  };

  roots.sort(compare);
  for (const node of byId.values()) node.children.sort(compare);

  const nodes: SessionTreeNode[] = [];
  const walk = (node: SessionTreeNode, depth: number): void => {
    node.depth = depth;
    nodes.push(node);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  return { roots, byId, nodes };
}

/** Derived status: empty log, recently active, idle, or stale. */
export function sessionStatus(
  meta: Pick<SessionTreeMeta, "messageCount" | "updatedAt">,
  now: Date = new Date(),
): SessionStatus {
  if (meta.messageCount === 0) return "empty";
  const updated = Date.parse(meta.updatedAt);
  if (!Number.isFinite(updated)) return "idle";
  const age = now.getTime() - updated;
  if (age <= ACTIVE_WINDOW_MS) return "active";
  if (age <= IDLE_WINDOW_MS) return "idle";
  return "stale";
}

/** Compact relative age (`now`, `5m`, `3h`, `2d`, `4w`, `2mo`, `1y`). */
export function formatAge(iso: string, now: Date = new Date()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "?";
  const ms = Math.max(0, now.getTime() - ts);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  const month = 30 * day;
  const year = 365 * day;
  if (ms < minute) return "now";
  if (ms < hour) return `${Math.floor(ms / minute)}m`;
  if (ms < day) return `${Math.floor(ms / hour)}h`;
  if (ms < week) return `${Math.floor(ms / day)}d`;
  if (ms < month) return `${Math.floor(ms / week)}w`;
  if (ms < year) return `${Math.floor(ms / month)}mo`;
  return `${Math.floor(ms / year)}y`;
}

/** Compact token total. */
export function formatTokenTotal(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Short id for display; full ids remain accepted by every resolver. */
export function shortSessionId(id: string, max = 12): string {
  return id.length <= max ? id : `${id.slice(0, max)}…`;
}

export interface RenderSessionTreeOptions {
  now?: Date;
  currentId?: string;
}

/**
 * Render the forest with branch glyphs. Roots carry no connector; each
 * child gets `├─`/`└─` and descendants inherit `│ ` continuation.
 */
export function renderSessionTree(
  forest: SessionForest,
  opts: RenderSessionTreeOptions = {},
): string {
  const now = opts.now ?? new Date();
  if (forest.roots.length === 0) return "(no saved sessions)";
  const lines: string[] = [];

  const walk = (
    node: SessionTreeNode,
    indent: string,
    isLast: boolean,
    isRoot: boolean,
  ): void => {
    const connector = isRoot ? "" : isLast ? "└─ " : "├─ ";
    const marker = node.id === opts.currentId ? "◆" : "●";
    const label = node.title ?? (node.branchName ? `(${node.branchName})` : "");
    const flags = [node.orphan ? "orphan" : "", node.cycle ? "cycle" : ""]
      .filter(Boolean)
      .join(",");
    const status = `${sessionStatus(node, now)}${flags ? ` !${flags}` : ""}`;
    const tokens = node.usage.inputTokens + node.usage.outputTokens;
    const cost = node.usage.costUsd > 0 ? ` $${node.usage.costUsd.toFixed(4)}` : "";
    lines.push(
      `${indent}${connector}${marker} ${shortSessionId(node.id)}` +
        `${label ? `  ${label}` : ""}` +
        `  [${status}]  ${node.messageCount}msg  ${formatTokenTotal(tokens)}tok${cost}` +
        `  ${formatAge(node.updatedAt, now)}`,
    );
    const childIndent = indent + (isRoot ? "" : isLast ? "   " : "│  ");
    node.children.forEach((child, index) => {
      walk(child, childIndent, index === node.children.length - 1, false);
    });
  };

  for (const root of forest.roots) walk(root, "", true, true);
  return lines.join("\n");
}

export interface FlatSession {
  node: SessionTreeNode;
  /** 1-based position in the rendered tree; accepted by jump. */
  index: number;
}

/** Flatten to the rendered order, 1-based, for jump-to-session. */
export function flattenSessionTree(forest: SessionForest): FlatSession[] {
  return forest.nodes.map((node, index) => ({ node, index: index + 1 }));
}

export type SessionRefResolution =
  | { ok: true; node: SessionTreeNode; index: number }
  | { ok: false; reason: "not-found" | "ambiguous"; matches: string[] };

/** Resolve `#n`, a full id, or an unambiguous id prefix. */
export function resolveSessionRef(
  forest: SessionForest,
  ref: string,
): SessionRefResolution {
  const trimmed = ref.trim();
  if (!trimmed) return { ok: false, reason: "not-found", matches: [] };
  const flat = flattenSessionTree(forest);

  if (/^\d+$/.test(trimmed)) {
    const hit = flat[Number(trimmed) - 1];
    return hit
      ? { ok: true, node: hit.node, index: hit.index }
      : { ok: false, reason: "not-found", matches: [] };
  }

  const exact = forest.byId.get(trimmed);
  if (exact) {
    const hit = flat.find((entry) => entry.node === exact)!;
    return { ok: true, node: exact, index: hit.index };
  }

  const matches = forest.nodes.filter((node) => node.id.startsWith(trimmed));
  if (matches.length === 1) {
    const node = matches[0]!;
    const hit = flat.find((entry) => entry.node === node)!;
    return { ok: true, node, index: hit.index };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", matches: matches.map((m) => m.id) };
  }
  return { ok: false, reason: "not-found", matches: [] };
}

/** Ids of a session and all of its descendants, parent first. */
export function subtreeSessionIds(forest: SessionForest, id: string): string[] {
  const root = forest.byId.get(id);
  if (!root) return [];
  const out: string[] = [];
  const walk = (node: SessionTreeNode): void => {
    out.push(node.id);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

/** JSON-safe view for `sessions tree --json`. */
export function sessionForestJson(
  forest: SessionForest,
  now: Date = new Date(),
): Array<Record<string, unknown>> {
  const convert = (node: SessionTreeNode): Record<string, unknown> => ({
    id: node.id,
    title: node.title,
    parentId: node.parentId,
    branchName: node.branchName,
    depth: node.depth,
    status: sessionStatus(node, now),
    age: formatAge(node.updatedAt, now),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    entryCount: node.entryCount,
    messageCount: node.messageCount,
    tokens: node.usage.inputTokens + node.usage.outputTokens,
    costUsd: node.usage.costUsd,
    orphan: node.orphan,
    cycle: node.cycle,
    children: node.children.map(convert),
  });
  return forest.roots.map(convert);
}
