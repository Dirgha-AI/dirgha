/**
 * Memory curator: prune empty entries and merge duplicates with a
 * dry-run preview by default.
 *
 * Works on both memory surfaces:
 *   - the long-term structured store at ~/.dirgha/memory
 *   - the opt-in project auto-memory file under ~/.dirgha/auto-memory
 *
 * Pure planning lives in `curateEntries`; the store/file adapters only
 * write when `dryRun` is explicitly false.
 */

import type { MemoryEntry, MemoryStore } from "./memory.js";
import {
  readAutoMemoryEntriesTrusted,
  writeAutoMemoryEntries,
  type AutoMemoryEntry,
  type AutoMemoryLocation,
} from "./auto-memory.js";
import {
  filterPersistedMemoryForRead,
  reportMemoryRetrievalDrop,
} from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

export interface CuratorEntry {
  id: string;
  title: string;
  description?: string;
  body: string;
  updatedAt?: string;
}

export interface CuratorRemoval {
  id: string;
  reason: string;
}

export interface CuratorMerge {
  targetId: string;
  sourceIds: string[];
  mergedBody: string;
}

export interface CuratorPlan {
  entries: CuratorEntry[];
  removed: CuratorRemoval[];
  merged: CuratorMerge[];
  changed: boolean;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function isEmptyEntry(entry: CuratorEntry): boolean {
  const body = entry.body.trim();
  const desc = (entry.description ?? "").trim();
  const title = entry.title.trim();
  const placeholderDesc = desc === "" || desc === "(no description)";
  if (body.length === 0 && placeholderDesc) return true;
  if (body.length === 0 && title.length === 0 && placeholderDesc) return true;
  return false;
}

function mergeBodies(entries: CuratorEntry[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const entry of entries) {
    for (const line of entry.body.split(/\r?\n/)) {
      const trimmed = line.trimEnd();
      const key = normalize(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      lines.push(trimmed);
    }
  }
  return lines.join("\n");
}

function newestFirst(entries: CuratorEntry[]): CuratorEntry[] {
  return [...entries].sort((a, b) => {
    const at = a.updatedAt ?? "";
    const bt = b.updatedAt ?? "";
    if (at !== bt) return at > bt ? -1 : 1;
    return 0;
  });
}

export function curateEntries(input: CuratorEntry[]): CuratorPlan {
  const removed: CuratorRemoval[] = [];
  const live: CuratorEntry[] = [];
  for (const entry of input) {
    if (isEmptyEntry(entry)) {
      removed.push({ id: entry.id, reason: "empty entry" });
    } else {
      live.push(entry);
    }
  }

  // Union entries that share a normalized body, title or description.
  const parent = live.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let cur = index;
    while (parent[cur] !== cur) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  const seenKeys = new Map<string, number>();
  live.forEach((entry, index) => {
    const normBody = normalize(entry.body);
    const normTitle = normalize(entry.title);
    const normDesc = normalize(entry.description ?? "");
    const keys: string[] = [];
    if (normBody) keys.push(`body:${normBody}`);
    if (normTitle && normTitle !== "(no description)") keys.push(`title:${normTitle}`);
    if (normDesc && normDesc !== "no description") keys.push(`desc:${normDesc}`);
    for (const key of keys) {
      const first = seenKeys.get(key);
      if (first !== undefined) union(first, index);
      else seenKeys.set(key, index);
    }
  });

  const groups: CuratorEntry[][] = [];
  const groupIndex = new Map<number, number>();
  live.forEach((entry, index) => {
    const root = find(index);
    let at = groupIndex.get(root);
    if (at === undefined) {
      at = groups.length;
      groupIndex.set(root, at);
      groups.push([]);
    }
    groups[at]!.push(entry);
  });

  const merged: CuratorMerge[] = [];
  const entries: CuratorEntry[] = [];
  for (const group of groups) {
    if (group.length === 1) {
      entries.push(group[0]!);
      continue;
    }
    const target = newestFirst(group)[0]!;
    const sourceIds = group.filter((e) => e.id !== target.id).map((e) => e.id);
    const body = mergeBodies([target, ...group.filter((e) => e.id !== target.id)]);
    const longestDesc = group
      .map((e) => (e.description ?? "").trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0];
    const mergedEntry: CuratorEntry = {
      ...target,
      title: target.title || group.find((e) => e.title.trim())?.title || target.id,
      description: longestDesc ?? target.description,
      body: body || target.body,
    };
    entries.push(mergedEntry);
    for (const sourceId of sourceIds) {
      removed.push({ id: sourceId, reason: `merged into ${target.id}` });
    }
    merged.push({
      targetId: target.id,
      sourceIds,
      mergedBody: mergedEntry.body,
    });
  }

  return {
    entries,
    removed,
    merged,
    changed: removed.length > 0 || merged.length > 0,
  };
}

export interface CurateStoreOptions {
  /** Default true: preview only, no store writes. */
  dryRun?: boolean;
}

export interface CurateStoreResult {
  plan: CuratorPlan;
  before: number;
  after: number;
  dryRun: boolean;
  /** Entries withheld by the read gate (never planned, merged or removed). */
  dropped: number;
}

export async function curateMemoryStore(
  store: MemoryStore,
  opts: CurateStoreOptions = {},
): Promise<CurateStoreResult> {
  const dryRun = opts.dryRun !== false;
  // Raw read: the apply path rewrites entries, so it must see (and preserve)
  // exactly what is on disk. The plan below still runs the read gate.
  const original = await store.listTrusted();
  // Read-time gate: a poisoned entry on disk is not curated, not displayed and
  // not rewritten. It is reported by rule id only and left untouched.
  const readable = filterPersistedMemoryForRead(original, (entry) =>
    redactMemoryText(
      [entry.id, entry.type, entry.name, entry.description, entry.body].join("\n"),
    ),
  );
  if (readable.dropped > 0) {
    reportMemoryRetrievalDrop("curator store", readable.dropped, readable.rules);
  }
  const gated = readable.kept.map(({ item }) => item);
  const byId = new Map<string, MemoryEntry>(gated.map((entry) => [entry.id, entry]));
  const plan = curateEntries(
    gated.map((entry) => ({
      id: entry.id,
      title: entry.name,
      description: entry.description,
      body: entry.body,
      updatedAt: entry.updatedAt,
    })),
  );

  if (!dryRun && plan.changed) {
    for (const entry of plan.entries) {
      const orig = byId.get(entry.id);
      if (!orig) continue;
      const nextDescription = entry.description ?? orig.description;
      const bodyChanged = entry.body !== orig.body;
      const descriptionChanged = nextDescription !== orig.description;
      const titleChanged = entry.title !== orig.name;
      if (bodyChanged || descriptionChanged || titleChanged) {
        await store.upsert({
          ...orig,
          name: entry.title,
          description: nextDescription,
          body: entry.body,
        });
      }
    }
    for (const removal of plan.removed) {
      await store.remove(removal.id);
    }
  }

  return {
    plan,
    before: gated.length,
    after: plan.entries.length,
    dryRun,
    dropped: readable.dropped,
  };
}

export interface CurateAutoMemoryResult {
  plan: CuratorPlan;
  before: number;
  after: number;
  dryRun: boolean;
  path?: string;
  /** Entries withheld by the read gate. */
  dropped: number;
  /** True when an apply was skipped because withheld entries remain on disk. */
  blocked?: boolean;
}

export async function curateAutoMemory(
  loc: AutoMemoryLocation,
  opts: CurateStoreOptions = {},
): Promise<CurateAutoMemoryResult> {
  const dryRun = opts.dryRun !== false;
  // Raw read: an apply rewrites the whole file, so it must start from disk.
  const original = await readAutoMemoryEntriesTrusted(loc);
  // Scan the exact line the assembly path replays (timestamp included), so a
  // poisoned timestamp cannot slip past a check on the note text alone.
  const readable = filterPersistedMemoryForRead(original, (entry) =>
    redactMemoryText(`- [${entry.timestamp}] ${entry.text}`),
  );
  if (readable.dropped > 0) {
    reportMemoryRetrievalDrop("curator auto-memory", readable.dropped, readable.rules);
  }
  const gated = readable.kept.map(({ item }) => item);
  const plan = curateEntries(
    gated.map((entry, index) => ({
      id: `${entry.timestamp || "note"}#${index}`,
      title: entry.text,
      body: entry.text,
      updatedAt: entry.timestamp,
    })),
  );

  let path: string | undefined;
  let blocked = false;
  if (!dryRun && readable.dropped > 0) {
    // The apply rewrites the whole file; that would delete the withheld
    // entries. Leave the file untouched until an operator handles them.
    blocked = true;
  } else if (!dryRun && plan.changed) {
    const next: AutoMemoryEntry[] = plan.entries.map((entry) => ({
      timestamp: entry.updatedAt || new Date().toISOString(),
      text: entry.body,
    }));
    path = await writeAutoMemoryEntries(loc, next);
  }

  return {
    plan,
    before: gated.length,
    after: plan.entries.length,
    dryRun,
    path,
    dropped: readable.dropped,
    ...(blocked ? { blocked } : {}),
  };
}
