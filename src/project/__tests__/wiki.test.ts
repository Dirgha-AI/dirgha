import { describe, expect, it } from "vitest";
import {
  buildRepoWiki,
  type WikiFs,
} from "../wiki-build.js";
import { parseSource } from "../wiki-parse.js";
import {
  WIKI_JSON_PATH,
  WIKI_MARKDOWN_PATH,
  type WikiModel,
} from "../wiki-model.js";

class MemoryWikiFs implements WikiFs {
  readonly files = new Map<string, string>();
  readonly writes: string[] = [];

  seed(path: string, content: string): this {
    this.files.set(path, content);
    return this;
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()]
      .filter((path) => !path.startsWith(".dirgha/"))
      .sort();
  }

  async readText(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeText(path: string, content: string): Promise<void> {
    this.files.set(path, content);
    this.writes.push(path);
  }
}

function fixtureFs(): MemoryWikiFs {
  return new MemoryWikiFs()
    .seed(
      "package.json",
      JSON.stringify({
        name: "demo-app",
        main: "src/main.ts",
        dependencies: { react: "^19.0.0" },
      }),
    )
    .seed("package-lock.json", "{}")
    .seed("tsconfig.json", "{}")
    .seed(
      "src/main.ts",
      [
        'import { helper } from "./lib/util";',
        'import React from "react";',
        "// export function commentedOut() {}",
        "/* export class Hidden {} */",
        "export interface Config { name: string }",
        "export async function run(): Promise<void> { helper(); }",
        'export const VERSION = "1";',
        "export default run;",
      ].join("\n"),
    )
    .seed(
      "src/lib/util.ts",
      ["export function helper() {}", "export default helper;"].join("\n"),
    )
    .seed(
      "py/app.py",
      [
        "from .service import serve",
        "import os",
        '__all__ = ["main"]',
        "def main():",
        "    serve()",
        "class _Private: pass",
        "def _hidden(): pass",
      ].join("\n"),
    )
    .seed("py/service.py", "def serve():\n    pass\n");
}

describe("static source extraction", () => {
  it("extracts TypeScript exports/imports and ignores comments", () => {
    const parsed = parseSource(
      "src/sample.ts",
      [
        'import { a } from "./a";',
        'import type { T } from "./types";',
        'const x = require("pkg");',
        "// export function fake() {}",
        "/* import y from './fake'; */",
        "export const one = 1;",
        "export type Shape = { x: number };",
        "export class Box {}",
        "export { a as alias };",
        "export * from './reexported';",
      ].join("\n"),
    );
    expect(parsed.language).toBe("typescript");
    expect(parsed.exports).toEqual(["Box", "alias", "one", "Shape"].sort());
    expect(parsed.imports).toEqual(["./a", "./reexported", "./types", "pkg"]);
  });

  it("extracts Python exports/imports with __all__ and relative modules", () => {
    const parsed = parseSource(
      "pkg/mod.py",
      [
        "from .sibling import thing",
        "from . import util",
        "import os, sys as system",
        "__all__ = ['public_fn', 'Thing']",
        "def public_fn():",
        "    pass",
        "class Thing:",
        "    pass",
        "# def commented(): pass",
      ].join("\n"),
    );
    expect(parsed.language).toBe("python");
    expect(parsed.exports).toEqual(["Thing", "public_fn"]);
    expect(parsed.imports).toEqual([".", ".sibling", "os", "sys"]);
  });

  it("falls back to top-level public Python symbols without __all__", () => {
    const parsed = parseSource(
      "pkg/plain.py",
      [
        "def visible():",
        "    pass",
        "async def also_visible():",
        "    pass",
        "def _private():",
        "    pass",
        "class Public:",
        "    pass",
        "class _Hidden:",
        "    pass",
      ].join("\n"),
    );
    expect(parsed.exports).toEqual(["Public", "also_visible", "visible"]);
  });
});

describe("repo wiki build", () => {
  it("builds deterministic modules, architecture, tech stack, and edges", async () => {
    const fs = fixtureFs();
    const first = await buildRepoWiki({ fs });

    expect(first.stats).toMatchObject({
      total: 4,
      parsed: 4,
      reused: 0,
      removed: 0,
      previousIndex: "missing",
    });
    expect(first.stats.changedPaths).toEqual([
      "py/app.py",
      "py/service.py",
      "src/lib/util.ts",
      "src/main.ts",
    ]);
    expect(first.model.repo.name).toBe("demo-app");
    expect(first.model.techStack).toEqual({
      languages: ["Python", "TypeScript"],
      manifests: ["package.json"],
      frameworks: ["React"],
      packageManager: "npm",
    });
    expect(first.model.architecture.entryPoints).toEqual(["src/main.ts"]);
    expect(first.model.modules.map((m) => m.directory)).toEqual([
      "py",
      "src",
      "src/lib",
    ]);

    const main = first.model.modules
      .flatMap((m) => m.files)
      .find((f) => f.path === "src/main.ts");
    expect(main?.exports).toEqual(["Config", "VERSION", "run"]);
    expect(main?.imports).toEqual(["./lib/util", "react"]);

    const app = first.model.modules
      .flatMap((m) => m.files)
      .find((f) => f.path === "py/app.py");
    expect(app?.exports).toEqual(["main"]);
    expect(app?.imports).toEqual([".service", "os"]);

    expect(first.model.architecture.dependencyEdges).toEqual([
      {
        from: "py/app.py",
        to: "py/service.py",
        specifier: ".service",
        kind: "local",
      },
      {
        from: "py/app.py",
        to: "os",
        specifier: "os",
        kind: "external",
      },
      {
        from: "src/main.ts",
        to: "src/lib/util.ts",
        specifier: "./lib/util",
        kind: "local",
      },
      {
        from: "src/main.ts",
        to: "react",
        specifier: "react",
        kind: "external",
      },
    ]);
    expect(first.model.architecture.externalDependencies).toEqual(["os", "react"]);
    expect(first.indexMarkdown).toContain("# Repo Wiki: demo-app");
    expect(first.indexMarkdown).toContain("### src/lib");
    expect(fs.files.get(WIKI_JSON_PATH)).toBe(
      `${JSON.stringify(first.model, null, 2)}\n`,
    );
    expect(fs.files.get(WIKI_MARKDOWN_PATH)).toBe(first.indexMarkdown);

    // Same inputs on a fresh fs => byte-identical JSON and markdown.
    const fresh = await buildRepoWiki({ fs: fixtureFs() });
    expect(fresh.indexMarkdown).toBe(first.indexMarkdown);
    expect(JSON.stringify(fresh.model)).toBe(JSON.stringify(first.model));
  });

  it("reuses unchanged hashes and re-parses only the changed file", async () => {
    const fs = fixtureFs();
    await buildRepoWiki({ fs });
    const firstJson = fs.files.get(WIKI_JSON_PATH);

    const second = await buildRepoWiki({ fs });
    expect(second.stats).toMatchObject({
      total: 4,
      parsed: 0,
      reused: 4,
      removed: 0,
      changedPaths: [],
      previousIndex: "used",
    });
    expect(fs.files.get(WIKI_JSON_PATH)).toBe(firstJson);

    fs.seed(
      "src/lib/util.ts",
      "export function helper() {}\nexport const extra = 1;\n",
    );
    const third = await buildRepoWiki({ fs });
    expect(third.stats).toMatchObject({
      total: 4,
      parsed: 1,
      reused: 3,
      removed: 0,
      changedPaths: ["src/lib/util.ts"],
      previousIndex: "used",
    });
    const util = third.model.modules
      .flatMap((m) => m.files)
      .find((f) => f.path === "src/lib/util.ts");
    expect(util?.exports).toEqual(["extra", "helper"]);

    fs.files.delete("py/service.py");
    const fourth = await buildRepoWiki({ fs });
    expect(fourth.stats).toMatchObject({
      total: 3,
      parsed: 0,
      reused: 3,
      removed: 1,
      changedPaths: [],
      previousIndex: "used",
    });
    expect(fourth.model.architecture.dependencyEdges).toContainEqual({
      from: "py/app.py",
      to: "unknown",
      specifier: ".service",
      kind: "unresolved",
    });
  });

  it("force rebuild re-parses every source file", async () => {
    const fs = fixtureFs();
    await buildRepoWiki({ fs });
    const forced = await buildRepoWiki({ fs, force: true });
    expect(forced.stats).toMatchObject({
      parsed: 4,
      reused: 0,
      changedPaths: [
        "py/app.py",
        "py/service.py",
        "src/lib/util.ts",
        "src/main.ts",
      ],
    });
  });

  it("reports unknown instead of fabricating values on an empty repo", async () => {
    const fs = new MemoryWikiFs();
    const result = await buildRepoWiki({ fs });
    expect(result.model.repo.name).toBe("unknown");
    expect(result.model.techStack).toEqual({
      languages: ["unknown"],
      manifests: [],
      frameworks: ["unknown"],
      packageManager: "unknown",
    });
    expect(result.model.architecture.entryPoints).toEqual([]);
    expect(result.model.architecture.summary).toContain("Entry points: unknown");
    expect(result.model.modules).toEqual([]);
    expect(result.indexMarkdown).toContain("Languages: unknown");
    expect(result.indexMarkdown).toContain("Entry points: unknown");
  });

  it("recovers from a corrupt previous wiki index with a visible reason", async () => {
    const fs = fixtureFs();
    fs.seed(WIKI_JSON_PATH, "{not json");
    const result = await buildRepoWiki({ fs });
    expect(result.stats.previousIndex).toBe("corrupt");
    expect(result.stats.parsed).toBe(4);
    expect(result.stats.reused).toBe(0);
    const parsed = JSON.parse(fs.files.get(WIKI_JSON_PATH) ?? "{}") as WikiModel;
    expect(parsed.generatedBy).toBe("dirgha-wiki");
  });
});
