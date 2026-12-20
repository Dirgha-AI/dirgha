/**
 * Project memory file support.
 *
 * A project may keep persistent instructions in a markdown file at the
 * repository root. The loader accepts the conventional AGENTS.md and
 * CLAUDE.md names alongside DIRGHA.md, walking up from the current
 * directory and picking the first match in precedence order:
 *
 *   DIRGHA.md  >  CLAUDE.md  >  AGENTS.md
 *
 * Nearest directory wins before the file-name precedence is applied.
 * This module is the single source of truth for that ordering so the
 * boot primer and `/memory project` agree.
 */

import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { join, parse, resolve } from "node:path";

export const PROJECT_MEMORY_FILES = ["DIRGHA.md", "CLAUDE.md", "AGENTS.md"] as const;
export type ProjectMemoryFileName = (typeof PROJECT_MEMORY_FILES)[number];

export const PROJECT_MEMORY_CAP_BYTES = 8_000;
const MAX_PARENT_WALK = 6;

export interface ProjectMemoryLocation {
  path: string;
  kind: ProjectMemoryFileName;
  directory: string;
}

export interface ProjectMemoryRead extends ProjectMemoryLocation {
  content: string;
  truncated: boolean;
}

function capContent(content: string): { content: string; truncated: boolean } {
  let truncated = false;
  const buf = Buffer.from(content, "utf8");
  if (buf.length > PROJECT_MEMORY_CAP_BYTES) {
    let end = PROJECT_MEMORY_CAP_BYTES;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    content =
      buf.subarray(0, end).toString("utf8") +
      "\n\n[...primer truncated to 8 KB...]";
    truncated = true;
  }
  return { content, truncated };
}

/**
 * Walk up from `startDir` and return the first project memory file in
 * precedence order. Returns null when none exists. Never writes.
 */
export function locateProjectMemoryFile(startDir: string): ProjectMemoryLocation | null {
  let dir = resolve(startDir);
  for (let depth = 0; depth < MAX_PARENT_WALK; depth++) {
    for (const name of PROJECT_MEMORY_FILES) {
      const path = join(dir, name);
      try {
        if (statSync(path).isFile()) {
          return { path, kind: name, directory: dir };
        }
      } catch {
        /* not present, keep walking */
      }
    }
    const next = parse(dir).dir;
    if (!next || next === dir) break;
    dir = next;
  }
  return null;
}

/** Read the active project memory file (capped at 8 KB), or null when absent. */
export async function readProjectMemory(startDir: string): Promise<ProjectMemoryRead | null> {
  const location = locateProjectMemoryFile(startDir);
  if (!location) return null;
  const raw = await readFile(location.path, "utf8");
  const capped = capContent(raw);
  return { ...location, ...capped };
}

/**
 * Append a markdown block to the active project memory file. When no
 * file exists yet, `AGENTS.md` is created in `startDir` (override with
 * `createFile`). Existing files are never overwritten or reordered.
 */
export async function appendProjectMemory(
  startDir: string,
  entry: string,
  opts: { createFile?: ProjectMemoryFileName } = {},
): Promise<{ path: string; kind: ProjectMemoryFileName; created: boolean }> {
  const body = entry.trim();
  if (!body) throw new Error("Cannot append an empty project memory entry.");
  const location = locateProjectMemoryFile(startDir);
  if (location) {
    const current = await readFile(location.path, "utf8").catch(() => "");
    const prefix = current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    await appendFile(location.path, `${prefix}${body}\n`, "utf8");
    return { path: location.path, kind: location.kind, created: false };
  }
  const kind = opts.createFile ?? "AGENTS.md";
  const dir = resolve(startDir);
  await mkdir(dir, { recursive: true });
  const path = join(dir, kind);
  const exists = await stat(path).then((s) => s.isFile()).catch(() => false);
  if (exists) {
    await appendFile(path, `${body}\n`, "utf8");
    return { path, kind, created: false };
  }
  await appendFile(path, `# ${kind}\n\n${body}\n`, "utf8");
  return { path, kind, created: true };
}

/** Synchronous variant used by the Ink boot path. */
export function readProjectMemorySync(startDir: string): ProjectMemoryRead | null {
  const location = locateProjectMemoryFile(startDir);
  if (!location) return null;
  try {
    const raw = readFileSync(location.path, "utf8");
    return { ...location, ...capContent(raw) };
  } catch {
    return null;
  }
}
