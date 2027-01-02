/**
 * Recently used models, persisted at ~/.dirgha/recent-models.json.
 *
 * The pickers mark and sort these first when the query is empty so switching
 * back to a model you just used takes one keypress. Reads are best-effort:
 * a missing or malformed file is treated as an empty list.
 */

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const RECENT_MODELS_LIMIT = 8;

export function recentModelsPath(): string {
  return join(homedir(), ".dirgha", "recent-models.json");
}

function parseRecent(text: string): string[] {
  if (!text.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= RECENT_MODELS_LIMIT) break;
  }
  return out;
}

export function readRecentModelsSync(): string[] {
  try {
    return parseRecent(readFileSync(recentModelsPath(), "utf8"));
  } catch {
    return [];
  }
}

export async function readRecentModels(): Promise<string[]> {
  try {
    return parseRecent(await readFile(recentModelsPath(), "utf8"));
  } catch {
    return [];
  }
}

export async function recordRecentModel(id: string): Promise<void> {
  const trimmed = id.trim();
  if (!trimmed) return;
  const current = await readRecentModels();
  const next = [trimmed, ...current.filter((entry) => entry !== trimmed)].slice(
    0,
    RECENT_MODELS_LIMIT,
  );
  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writeFile(recentModelsPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
}
