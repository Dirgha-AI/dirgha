/** Filesystem discovery shared by custom agent and command loaders. */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Recursively list files under `root` whose name satisfies `accept`.
 * Missing directories yield an empty list (a user without `.dirgha/agents`
 * is the normal case, not an error). Entries are sorted so load order and
 * duplicate-name errors are deterministic.
 */
export async function listFiles(
  root: string,
  accept: (name: string) => boolean,
): Promise<string[]> {
  const exists = await stat(root)
    .then((info) => info.isDirectory())
    .catch(() => false);
  if (!exists) return [];
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir).catch(() => [] as string[]);
    entries.sort();
    for (const name of entries) {
      const abs = join(dir, name);
      const info = await stat(abs).catch(() => undefined);
      if (!info) continue;
      if (info.isDirectory()) await walk(abs);
      else if (info.isFile() && accept(name)) out.push(abs);
    }
  };
  await walk(root);
  return out;
}

/**
 * Strip a leading "<path>: " from an error message so per-file issue lists
 * do not repeat the path they already carry. Greedy regex stripping is
 * wrong here: the detail itself may contain ": ".
 */
export function errorDetail(error: unknown, path: string): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.startsWith(`${path}: `) ? text.slice(path.length + 2) : text;
}
