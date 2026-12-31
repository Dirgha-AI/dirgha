import type { ProjectFs } from "../project-fs.js";

/** In-memory `ProjectFs` for deterministic store tests. */
export class MemoryProjectFs implements ProjectFs {
  readonly files = new Map<string, string>();

  seed(path: string, content: string): this {
    this.files.set(path, content);
    return this;
  }

  async listFiles(prefix: string): Promise<string[]> {
    const clean = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
    const withSlash = `${clean}/`;
    return [...this.files.keys()]
      .filter((path) => path === clean || path.startsWith(withSlash))
      .sort();
  }

  async listDirs(prefix: string): Promise<string[]> {
    const clean = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
    const dirs = new Set<string>();
    for (const path of this.files.keys()) {
      const parts = path.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (!clean || dir === clean || dir.startsWith(`${clean}/`)) dirs.add(dir);
      }
    }
    return [...dirs].sort();
  }

  async readText(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeText(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
}
