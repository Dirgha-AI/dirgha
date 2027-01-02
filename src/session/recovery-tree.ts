/**
 * Crash-safe JSONL recovery tree keyed by id/parentId: each line is one
 * immutable `{v:1,id,parentId,ts,type,payload}` entry and a branch is any
 * entry whose parentId names an earlier entry. Appends are one write + fsync;
 * a torn trailing line from a killed process is ignored and repaired away.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface RecoveryEntry {
  v: 1; id: string; parentId: string | null; ts: string; type: string; payload: Record<string, unknown>;
}
export interface RecoveryNode extends RecoveryEntry { children: RecoveryNode[]; depth: number; }
export interface RecoveryForest { roots: RecoveryNode[]; leaves: RecoveryNode[]; }
export interface AppendRecoveryEntry {
  id: string; parentId: string | null; type: string; payload?: Record<string, unknown>; ts?: string;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isEntry(value: unknown): value is RecoveryEntry {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return e.v === 1 && typeof e.id === "string" && e.id.length > 0 &&
    (e.parentId === null || typeof e.parentId === "string") &&
    typeof e.ts === "string" && typeof e.type === "string" && e.type.length > 0 &&
    Boolean(e.payload) && typeof e.payload === "object" && !Array.isArray(e.payload);
}

/** Parse JSONL entries; a torn trailing line is dropped, a corrupt middle line throws. */
export function parseRecoveryEntries(raw: string, source = "recovery tree"): RecoveryEntry[] {
  const lines = raw.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last -= 1;
  const out: RecoveryEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i <= last; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (i === last) break;
      throw new Error(`corrupt recovery line ${i + 1} in ${source}`);
    }
    if (!isEntry(parsed)) {
      if (i === last) break;
      throw new Error(`invalid recovery entry at line ${i + 1} in ${source}`);
    }
    if (seen.has(parsed.id)) throw new Error(`duplicate recovery id ${parsed.id} in ${source}`);
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

/**
 * Fold append-ordered entries into a forest. Only earlier entries can be a
 * parent, so branches cannot form cycles; unknown or later parents become
 * roots instead of aborting recovery.
 */
export function buildRecoveryForest(entries: readonly RecoveryEntry[]): RecoveryForest {
  const byId = new Map<string, RecoveryNode>();
  const roots: RecoveryNode[] = [];
  entries.forEach((entry, index) => {
    if (byId.has(entry.id)) throw new Error(`duplicate recovery id ${entry.id}`);
    const node: RecoveryNode = { ...entry, children: [], depth: 0 };
    byId.set(entry.id, node);
    const parentIndex = entry.parentId ? entries.findIndex((candidate) => candidate.id === entry.parentId) : -1;
    if (parentIndex >= 0 && parentIndex < index) byId.get(entry.parentId!)!.children.push(node);
    else roots.push(node);
  });
  const compare = (a: RecoveryNode, b: RecoveryNode): number =>
    a.ts === b.ts ? a.id.localeCompare(b.id) : a.ts.localeCompare(b.ts);
  const walk = (node: RecoveryNode, depth: number): void => {
    node.depth = depth;
    node.children.sort(compare);
    for (const child of node.children) walk(child, depth + 1);
  };
  roots.sort(compare);
  for (const root of roots) walk(root, 0);
  const leaves = [...byId.values()].filter((node) => node.children.length === 0).sort(compare);
  return { roots, leaves };
}

export class RecoveryTree {
  private readonly ids: Set<string>;

  constructor(readonly path: string, private readonly sync: (fd: number) => void = fsyncSync) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") raw = "";
      else throw error;
    }
    const entries = parseRecoveryEntries(raw, path);
    const canonical = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    if (raw !== canonical) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, canonical, { encoding: "utf8", mode: 0o600 });
    }
    this.ids = new Set(entries.map((entry) => entry.id));
  }

  readAll(): RecoveryEntry[] {
    try {
      return parseRecoveryEntries(readFileSync(this.path, "utf8"), this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  append(entry: AppendRecoveryEntry): RecoveryEntry {
    if (!ID_PATTERN.test(entry.id)) throw new Error(`invalid recovery entry id: ${entry.id}`);
    if (this.ids.has(entry.id)) throw new Error(`duplicate recovery id: ${entry.id}`);
    if (entry.parentId === entry.id) throw new Error("recovery entry cannot parent itself");
    if (entry.parentId !== null && !this.ids.has(entry.parentId)) {
      throw new Error(`unknown parent ${entry.parentId} for ${entry.id}`);
    }
    const built: RecoveryEntry = {
      v: 1, id: entry.id, parentId: entry.parentId, ts: entry.ts ?? new Date().toISOString(),
      type: entry.type, payload: entry.payload ?? {},
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, `${JSON.stringify(built)}\n`);
      this.sync(fd);
    } finally {
      closeSync(fd);
    }
    this.ids.add(built.id);
    return built;
  }

  load(): RecoveryForest {
    return buildRecoveryForest(this.readAll());
  }

  pathTo(id: string): RecoveryEntry[] {
    const byId = new Map(this.readAll().map((entry) => [entry.id, entry]));
    let current = byId.get(id);
    if (!current) throw new Error(`unknown recovery entry: ${id}`);
    const chain: RecoveryEntry[] = [];
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return chain.reverse();
  }
}
