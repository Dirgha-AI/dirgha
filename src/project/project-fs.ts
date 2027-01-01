/**
 * Minimal text-filesystem boundary for project-local stores
 * (`.dirgha/knowledge`, `.dirgha/rules`, `.dirgha/memory`). Tests inject
 * an in-memory implementation; production uses `createNodeProjectFs`.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface ProjectFs {
  /** Sorted repo-relative POSIX paths for files under `prefix`. */
  listFiles(prefix: string): Promise<string[]>;
  /** Sorted repo-relative directories under `prefix` (skips node_modules/.git). */
  listDirs?(prefix: string): Promise<string[]>;
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
}

export function createNodeProjectFs(root: string): ProjectFs {
  const walk = async (dirRel: string, out: string[]): Promise<void> => {
    const abs = dirRel ? join(root, dirRel) : root;
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(rel, out);
      else if (entry.isFile()) out.push(rel);
    }
  };
  return {
    async listFiles(prefix) {
      const clean = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
      const out: string[] = [];
      await walk(clean, out);
      return out.sort();
    },
    async listDirs(prefix) {
      const clean = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
      const out: string[] = [];
      const walkDirs = async (dirRel: string): Promise<void> => {
        const abs = dirRel ? join(root, dirRel) : root;
        const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
          out.push(rel);
          await walkDirs(rel);
        }
      };
      await walkDirs(clean);
      return out.sort();
    },
    async readText(path) {
      try {
        return await readFile(join(root, path), "utf8");
      } catch {
        return null;
      }
    },
    async writeText(path, content) {
      const abs = join(root, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    },
  };
}
