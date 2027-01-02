/**
 * Favourite models, persisted at ~/.dirgha/favourite-models.json.
 *
 * The pickers sort favourites right after the default model and before the
 * recently used ones when the query is empty, so a model you starred stays a
 * keypress away. Reads are best-effort: a missing or malformed file is
 * treated as an empty list.
 */

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function favouriteModelsPath(): string {
  return join(homedir(), ".dirgha", "favourite-models.json");
}

function parseFavourites(text: string): string[] {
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
  }
  return out;
}

export function readFavouriteModelsSync(): string[] {
  try {
    return parseFavourites(readFileSync(favouriteModelsPath(), "utf8"));
  } catch {
    return [];
  }
}

export async function readFavouriteModels(): Promise<string[]> {
  try {
    return parseFavourites(await readFile(favouriteModelsPath(), "utf8"));
  } catch {
    return [];
  }
}

async function writeFavourites(list: string[]): Promise<void> {
  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writeFile(favouriteModelsPath(), JSON.stringify(list, null, 2) + "\n", "utf8");
}

/** Add or remove a model id; returns the new list. */
export async function toggleFavouriteModel(id: string): Promise<string[]> {
  const trimmed = id.trim();
  if (!trimmed) return readFavouriteModels();
  const current = await readFavouriteModels();
  const next = current.includes(trimmed)
    ? current.filter((entry) => entry !== trimmed)
    : [...current, trimmed];
  await writeFavourites(next);
  return next;
}

export async function setFavouriteModels(ids: string[]): Promise<string[]> {
  const next = parseFavourites(JSON.stringify(ids));
  await writeFavourites(next);
  return next;
}
