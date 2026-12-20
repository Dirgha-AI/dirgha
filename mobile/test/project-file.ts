import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Locate a repository file from either `mobile/` (vitest root) or the repo
 * root (when invoked with a root cwd). jsdom leaves `import.meta.url` as an
 * http URL, so path resolution walks up from the working directory.
 */
export function projectFile(relative: string): string {
  let dir = process.cwd();
  for (;;) {
    for (const prefix of ["", "mobile/"]) {
      const candidate = resolve(dir, prefix + relative);
      if (existsSync(candidate)) return candidate;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error(`${relative} not found`);
    dir = parent;
  }
}
