/**
 * Bounded, path-scoped project memory (`.dirgha/memory/project-memory.jsonl`).
 *
 * Append-only JSONL with hard caps on entry count, per-entry text length,
 * and total serialized bytes. Oldest entries are evicted first. Entries
 * carry path globs so reads can filter to memory relevant to one file;
 * an entry with no paths defaults to `**` (applies repo-wide).
 */

import { matchesAnyGlob, normalizeRepoPath } from "./glob.js";
import {
  createNodeProjectFs,
  type ProjectFs,
} from "./project-fs.js";

export const PROJECT_MEMORY_PATH = ".dirgha/memory/project-memory.jsonl";

export const DEFAULT_PROJECT_MEMORY_LIMITS = {
  maxEntries: 200,
  maxTextChars: 2000,
  maxBytes: 256 * 1024,
} as const;

export class ProjectMemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectMemoryError";
  }
}

export interface ProjectMemoryEntry {
  id: string;
  text: string;
  paths: string[];
  tags: string[];
  createdAt: string;
}

export interface ProjectMemoryOptions {
  maxEntries?: number;
  maxTextChars?: number;
  maxBytes?: number;
  now?: () => string;
  storagePath?: string;
}

export interface AppendProjectMemoryInput {
  text: string;
  paths?: readonly string[];
  tags?: readonly string[];
  id?: string;
  createdAt?: string;
}

export interface ReadProjectMemoryOptions {
  /** Repo-relative file path; when set, only matching entries return. */
  path?: string;
  /** Return at most the most recent N matching entries (chronological). */
  limit?: number;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new ProjectMemoryError(`${name} must be a positive integer`);
  }
  return value;
}

function normalizeList(values: readonly string[] | undefined): string[] {
  const cleaned = (values ?? [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return [...new Set(cleaned)].sort();
}

function parseEntry(line: string, lineNumber: number): ProjectMemoryEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ProjectMemoryError(
      `corrupt project memory entry at line ${lineNumber}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new ProjectMemoryError(
      `corrupt project memory entry at line ${lineNumber}`,
    );
  }
  const raw = parsed as Record<string, unknown>;
  const isStringArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((item) => typeof item === "string");
  if (
    typeof raw.id !== "string" ||
    typeof raw.text !== "string" ||
    !isStringArray(raw.paths) ||
    !isStringArray(raw.tags) ||
    typeof raw.createdAt !== "string"
  ) {
    throw new ProjectMemoryError(
      `corrupt project memory entry at line ${lineNumber}`,
    );
  }
  return {
    id: raw.id,
    text: raw.text,
    paths: raw.paths,
    tags: raw.tags,
    createdAt: raw.createdAt,
  };
}

function serialize(entries: readonly ProjectMemoryEntry[]): string {
  if (entries.length === 0) return "";
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

export class ProjectMemoryStore {
  readonly maxEntries: number;
  readonly maxTextChars: number;
  readonly maxBytes: number;
  readonly storagePath: string;
  private readonly now: () => string;

  constructor(
    private readonly fs: ProjectFs,
    options: ProjectMemoryOptions = {},
  ) {
    this.maxEntries = positiveInt(
      options.maxEntries,
      DEFAULT_PROJECT_MEMORY_LIMITS.maxEntries,
      "maxEntries",
    );
    this.maxTextChars = positiveInt(
      options.maxTextChars,
      DEFAULT_PROJECT_MEMORY_LIMITS.maxTextChars,
      "maxTextChars",
    );
    this.maxBytes = positiveInt(
      options.maxBytes,
      DEFAULT_PROJECT_MEMORY_LIMITS.maxBytes,
      "maxBytes",
    );
    this.storagePath = options.storagePath ?? PROJECT_MEMORY_PATH;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private async load(): Promise<ProjectMemoryEntry[]> {
    const text = await this.fs.readText(this.storagePath);
    if (!text) return [];
    const lines = text.split(/\r?\n/);
    const entries: ProjectMemoryEntry[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      entries.push(parseEntry(line, i + 1));
    }
    return entries;
  }

  private nextId(entries: readonly ProjectMemoryEntry[]): string {
    let max = 0;
    for (const entry of entries) {
      const match = entry.id.match(/^mem-(\d+)$/);
      if (match) max = Math.max(max, Number.parseInt(match[1], 10));
    }
    return `mem-${max + 1}`;
  }

  async append(input: AppendProjectMemoryInput): Promise<ProjectMemoryEntry> {
    const trimmed = input.text.trim();
    if (!trimmed) throw new ProjectMemoryError("memory text must not be empty");
    const text = trimmed.slice(0, this.maxTextChars).trimEnd();

    const paths = normalizeList(input.paths);
    const effectivePaths = paths.length > 0 ? paths : ["**"];
    const tags = normalizeList(input.tags);

    const existing = await this.load();
    const id = input.id?.trim() || this.nextId(existing);
    if (!SLUG.test(id)) {
      throw new ProjectMemoryError(
        "memory id must match [A-Za-z0-9][A-Za-z0-9._-]*",
      );
    }
    if (existing.some((entry) => entry.id === id)) {
      throw new ProjectMemoryError(`duplicate project memory id "${id}"`);
    }
    const createdAt = input.createdAt?.trim() || this.now();
    if (!createdAt) {
      throw new ProjectMemoryError("createdAt must not be empty");
    }

    const entry: ProjectMemoryEntry = {
      id,
      text,
      paths: effectivePaths,
      tags,
      createdAt,
    };
    if (Buffer.byteLength(JSON.stringify(entry), "utf8") > this.maxBytes) {
      throw new ProjectMemoryError(
        "memory entry exceeds maxBytes; shorten text or raise maxBytes",
      );
    }

    let entries = [...existing, entry];
    while (entries.length > this.maxEntries) entries.shift();
    let serialized = serialize(entries);
    while (
      entries.length > 1 &&
      Buffer.byteLength(serialized, "utf8") > this.maxBytes
    ) {
      entries.shift();
      serialized = serialize(entries);
    }
    if (Buffer.byteLength(serialized, "utf8") > this.maxBytes) {
      throw new ProjectMemoryError(
        "memory entry exceeds maxBytes after serialization",
      );
    }
    await this.fs.writeText(this.storagePath, serialized);
    return entry;
  }

  async read(options: ReadProjectMemoryOptions = {}): Promise<ProjectMemoryEntry[]> {
    let entries = await this.load();
    if (options.path !== undefined) {
      const normalized = normalizeRepoPath(options.path);
      if (!normalized) return [];
      entries = entries.filter((entry) =>
        matchesAnyGlob(normalized, entry.paths),
      );
    }
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 0) {
        throw new ProjectMemoryError("limit must be a non-negative integer");
      }
      if (options.limit === 0) return [];
      entries = entries.slice(-options.limit);
    }
    return entries;
  }

  async clear(): Promise<void> {
    await this.fs.writeText(this.storagePath, "");
  }
}

export interface CreateProjectMemoryOptions extends ProjectMemoryOptions {
  cwd?: string;
  fs?: ProjectFs;
}

export function createProjectMemoryStore(
  options: CreateProjectMemoryOptions = {},
): ProjectMemoryStore {
  const cwd = options.cwd ?? process.cwd();
  const fs = options.fs ?? createNodeProjectFs(cwd);
  return new ProjectMemoryStore(fs, options);
}
