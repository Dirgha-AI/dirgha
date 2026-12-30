/**
 * Deterministic repository codemaps (W1-05 first slice).
 *
 * Builds one opt-in, read-consistent JSON map of a repository from the files
 * on disk: modules (path, language, LOC, exported/defined symbols), resolved
 * dependency edges, entry points, a module → test map, cycles, and explicit
 * misses for relative imports that do not resolve. Nothing is invented: an
 * unresolved relative import is reported in `misses`, never given a guessed
 * target.
 *
 * The output is sorted and byte-deterministic for a fixed input and clock
 * (`dirgha.repomap.v1`). Secret-shaped paths (.env, *.pem, *.key, id_rsa,
 * credentials) are never read and are listed under `skipped`; heavy trees
 * (node_modules, .git, dist, build, coverage, .dirgha, .cache) are skipped
 * before any read. No network calls and no home-directory traversal.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

export const REPOMAP_SCHEMA = "dirgha.repomap.v1" as const;

export type RepoMapLanguage = "typescript" | "javascript" | "python" | "rust" | "go";

export interface RepoMapImport {
  specifier: string;
  /** Repo-relative module id when the import resolves inside the repository. */
  resolved?: string;
  /** True for package/external imports that leave the repository. */
  external?: boolean;
}

export interface RepoMapModule {
  id: string;
  language: RepoMapLanguage;
  loc: number;
  exports: string[];
  definitions: string[];
  imports: RepoMapImport[];
  isTest: boolean;
  isEntryPoint: boolean;
}

export interface RepoMapMiss {
  from: string;
  specifier: string;
  reason: string;
}

export interface RepoMapSkip {
  path: string;
  reason: string;
}

export interface RepoMapTestEdge {
  module: string;
  tests: string[];
}

export interface RepoMap {
  schema: typeof REPOMAP_SCHEMA;
  provenance: {
    generator: "dirgha-codemap";
    generatedAt: string;
    commit: string;
    root: string;
  };
  summary: {
    modules: number;
    edges: number;
    tests: number;
    entryPoints: number;
    misses: number;
    skipped: number;
  };
  modules: RepoMapModule[];
  entryPoints: string[];
  testMap: RepoMapTestEdge[];
  cycles: string[][];
  misses: RepoMapMiss[];
  skipped: RepoMapSkip[];
}

export interface BuildRepoMapOptions {
  root: string;
  commit?: string;
  now?: () => string;
  includeTests?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".dirgha",
  ".cache",
  ".next",
  "__pycache__",
  "target",
]);

const LANGUAGES: Record<string, RepoMapLanguage> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
};

const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.|$)/,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.|$)/i,
  /(^|\/)credentials?(\.|$)/i,
];

const MAX_DEFAULT_FILES = 5000;
const MAX_DEFAULT_FILE_BYTES = 256 * 1024;

function isTestFile(rel: string): boolean {
  const base = basename(rel).toLowerCase();
  return (
    /\.(test|spec)\.(ts|tsx|js|mjs|cjs)$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.(py|go)$/.test(base) ||
    rel.split("/").includes("__tests__") ||
    rel.split("/").includes("tests")
  );
}

function isSecretFile(rel: string): boolean {
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(rel));
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

function walk(root: string, options: BuildRepoMapOptions): {
  files: string[];
  skipped: RepoMapSkip[];
} {
  const files: string[] = [];
  const skipped: RepoMapSkip[] = [];
  const maxFiles = options.maxFiles ?? MAX_DEFAULT_FILES;
  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const full = join(dir, entry.name);
      const rel = toPosix(relative(root, full));
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(rel)) {
        skipped.push({ path: rel, reason: "secret-pattern" });
        continue;
      }
      const language = LANGUAGES[extname(entry.name).toLowerCase()];
      if (!language) continue;
      const size = statSync(full).size;
      if (size > (options.maxFileBytes ?? MAX_DEFAULT_FILE_BYTES)) {
        skipped.push({ path: rel, reason: "oversize" });
        continue;
      }
      files.push(rel);
    }
  };
  visit(root);
  return { files, skipped };
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function parseModule(
  rel: string,
  content: string,
  language: RepoMapLanguage,
): { exports: string[]; definitions: string[]; rawImports: string[] } {
  const exports: string[] = [];
  const definitions: string[] = [];
  const rawImports: string[] = [];
  if (language === "typescript" || language === "javascript") {
    const importRe =
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"\n]*?\s+from\s+)?["']([^"']+)["']/g;
    for (const m of content.matchAll(importRe)) rawImports.push(m[1]!);
    for (const m of content.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) rawImports.push(m[1]!);
    for (const m of content.matchAll(
      /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z0-9_$]+)/g,
    )) {
      exports.push(m[1]!);
    }
    for (const m of content.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const piece of m[1]!.split(",")) {
        const name = piece.trim().split(/\s+as\s+/).pop()?.trim();
        if (name && /^[A-Za-z0-9_$]+$/.test(name)) exports.push(name);
      }
    }
    for (const m of content.matchAll(
      /\b(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/g,
    )) {
      definitions.push(m[1]!);
    }
  } else if (language === "python") {
    for (const m of content.matchAll(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/gm)) rawImports.push(m[1]!);
    for (const m of content.matchAll(/^\s*import\s+([A-Za-z0-9_., ]+)/gm)) {
      for (const part of m[1]!.split(",")) rawImports.push(part.trim().split(/\s+/)[0]!);
    }
    for (const m of content.matchAll(/^(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      definitions.push(m[1]!);
      if (!m[1]!.startsWith("_")) exports.push(m[1]!);
    }
  } else if (language === "rust") {
    for (const m of content.matchAll(/^\s*use\s+([^;]+);/gm)) rawImports.push(m[1]!.trim());
    for (const m of content.matchAll(/\bpub\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const)\s+([A-Za-z0-9_]+)/g)) {
      definitions.push(m[1]!);
      exports.push(m[1]!);
    }
  } else if (language === "go") {
    for (const m of content.matchAll(/^\s*(?:import\s+)?"([^"]+)"/gm)) rawImports.push(m[1]!);
    for (const m of content.matchAll(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      definitions.push(m[1]!);
      if (/^[A-Z]/.test(m[1]!)) exports.push(m[1]!);
    }
  }
  return {
    exports: uniqueSorted(exports),
    definitions: uniqueSorted(definitions),
    rawImports: uniqueSorted(rawImports),
  };
}

function resolveRelative(
  fromId: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const baseDir = dirname(fromId);
  const target = toPosix(join(baseDir, specifier)).replace(/^\.\//, "");
  const candidates = [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    `${target}.mts`,
    `${target}.js`,
    `${target}.mjs`,
    `${target}.cjs`,
    `${target}.jsx`,
    `${target}/index.ts`,
    `${target}/index.tsx`,
    `${target}/index.js`,
    `${target}/index.mjs`,
    `${target}/__init__.py`,
    `${target}.py`,
    `${target}.rs`,
    `${target}.go`,
  ];
  for (const candidate of candidates) if (known.has(candidate)) return candidate;
  return undefined;
}

function findCycles(modules: readonly RepoMapModule[]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const mod of modules) {
    adjacency.set(
      mod.id,
      uniqueSorted(
        mod.imports
          .map((i) => i.resolved)
          .filter((value): value is string => typeof value === "string"),
      ),
    );
  }
  const cycles = new Set<string>();
  const visit = (start: string, node: string, path: string[]): void => {
    for (const next of adjacency.get(node) ?? []) {
      if (next === start && path.length > 1) {
        const normalized = [...path].sort().join(" -> ");
        cycles.add(normalized);
        continue;
      }
      if (path.includes(next) || path.length > 64) continue;
      visit(start, next, [...path, next]);
    }
  };
  for (const mod of modules) visit(mod.id, mod.id, [mod.id]);
  return [...cycles].sort().map((cycle) => cycle.split(" -> "));
}

function detectEntryPoints(root: string, modules: readonly RepoMapModule[]): string[] {
  const entries = new Set<string>();
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        main?: string;
        bin?: string | Record<string, string>;
      };
      const add = (value: string | undefined): void => {
        if (!value) return;
        const normalized = toPosix(value).replace(/^\.\//, "");
        for (const candidate of [normalized, `${normalized}.ts`, `${normalized}.js`, normalized.replace(/^dist\//, "src/").replace(/\.js$/, ".ts")]) {
          if (modules.some((m) => m.id === candidate)) entries.add(candidate);
        }
      };
      add(pkg.main);
      if (typeof pkg.bin === "string") add(pkg.bin);
      else if (pkg.bin) for (const value of Object.values(pkg.bin)) add(value);
    } catch {
      /* malformed package.json is not an entry-point source */
    }
  }
  for (const mod of modules) {
    if (mod.isTest) continue;
    const base = basename(mod.id);
    if (/^(index|main|cli|server|app)\.(ts|tsx|js|mjs|py|rs|go)$/.test(base) && mod.id.split("/").length <= 2) {
      entries.add(mod.id);
    }
  }
  return [...entries].sort();
}

function readCommit(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * Build the deterministic repository map. Every module and edge cites a
 * repo-relative file path and the commit (or "unknown" outside git).
 */
export function buildRepoMap(options: BuildRepoMapOptions): RepoMap {
  const root = resolve(options.root);
  const now = options.now ?? (() => new Date().toISOString());
  const commit = options.commit ?? readCommit(root);
  const { files, skipped } = walk(root, options);
  const known = new Set(files);
  const modules: RepoMapModule[] = [];
  const allParsed: RepoMapModule[] = [];
  const misses: RepoMapMiss[] = [];
  for (const rel of files.sort()) {
    const content = readFileSync(join(root, rel), "utf8");
    const language = LANGUAGES[extname(rel).toLowerCase()]!;
    const parsed = parseModule(rel, content, language);
    const imports: RepoMapImport[] = [];
    for (const specifier of parsed.rawImports) {
      if (specifier.startsWith(".")) {
        const resolved = resolveRelative(rel, specifier, known);
        if (resolved) imports.push({ specifier, resolved });
        else {
          imports.push({ specifier });
          misses.push({ from: rel, specifier, reason: "unresolved-relative-import" });
        }
      } else {
        imports.push({ specifier, external: true });
      }
    }
    const mod: RepoMapModule = {
      id: rel,
      language,
      loc: content.split("\n").length,
      exports: parsed.exports,
      definitions: parsed.definitions,
      imports,
      isTest: isTestFile(rel),
      isEntryPoint: false,
    };
    allParsed.push(mod);
    if (options.includeTests || !mod.isTest) modules.push(mod);
  }
  const entryPoints = detectEntryPoints(root, modules);
  for (const mod of modules) mod.isEntryPoint = entryPoints.includes(mod.id);

  const testModules = allParsed.filter((m) => m.isTest);
  const testMap: RepoMapTestEdge[] = [];
  for (const mod of modules) {
    if (mod.isTest) continue;
    const tests = testModules
      .filter((t) => t.imports.some((imp) => imp.resolved === mod.id))
      .map((t) => t.id);
    if (tests.length > 0) testMap.push({ module: mod.id, tests: tests.sort() });
  }
  testMap.sort((a, b) => (a.module < b.module ? -1 : 1));
  misses.sort((a, b) =>
    a.from === b.from ? (a.specifier < b.specifier ? -1 : 1) : a.from < b.from ? -1 : 1,
  );
  skipped.sort((a, b) => (a.path < b.path ? -1 : 1));
  const edges = modules.reduce(
    (count, mod) => count + mod.imports.filter((i) => i.resolved !== undefined).length,
    0,
  );
  return {
    schema: REPOMAP_SCHEMA,
    provenance: {
      generator: "dirgha-codemap",
      generatedAt: now(),
      commit,
      root: basename(root),
    },
    summary: {
      modules: modules.length,
      edges,
      tests: testModules.length,
      entryPoints: entryPoints.length,
      misses: misses.length,
      skipped: skipped.length,
    },
    modules,
    entryPoints,
    testMap,
    cycles: findCycles(modules),
    misses,
    skipped,
  };
}

export function serializeRepoMap(map: RepoMap): string {
  return JSON.stringify(map, null, 2) + "\n";
}

/** Write the map to `out` (creating parent dirs). Returns bytes written. */
export function writeRepoMap(map: RepoMap, out: string): number {
  const content = serializeRepoMap(map);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, content, "utf8");
  return Buffer.byteLength(content, "utf8");
}
