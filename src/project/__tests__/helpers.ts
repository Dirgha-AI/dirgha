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

  async readText(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeText(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
}
