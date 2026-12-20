/**
 * Repo Wiki scanner and incremental builder.
 *
 * `buildRepoWiki` walks a repo through an injected `WikiFs`, statically
 * extracts symbols/imports, derives architecture and tech stack, and
 * writes `.dirgha/wiki/wiki.json` + `.dirgha/wiki/index.md`. Rebuilds
 * hash every source file and re-parse only files whose hash changed;
 * unchanged records are reused from the previous JSON.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { normalizeRepoPath } from "./glob.js";
import {
  isParsedSource,
  languageForPath,
  parseSource,
} from "./wiki-parse.js";
import { detectEntryPoints, detectTechStack } from "./wiki-stack.js";
import { renderWikiMarkdown } from "./wiki-render.js";
import {
  WIKI_JSON_PATH,
  WIKI_MARKDOWN_PATH,
  WIKI_SCHEMA_VERSION,
  type WikiBuildResult,
  type WikiDependencyEdge,
  type WikiFileEntry,
  type WikiModel,
  type WikiModule,
} from "./wiki-model.js";

export interface WikiFs {
  /** Sorted repo-relative POSIX paths (ignored dirs already excluded). */
  listFiles(): Promise<string[]>;
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".dirgha",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "target",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
]);

/** Real filesystem adapter rooted at `root`; all paths are repo-relative. */
export function createNodeWikiFs(root: string): WikiFs {
  const walk = async (dirRel: string, out: string[]): Promise<void> => {
    const abs = dirRel ? join(root, dirRel) : root;
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(rel, out);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  return {
    async listFiles() {
      const out: string[] = [];
      await walk("", out);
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

const MANIFEST_FILES = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Gemfile",
  "composer.json",
];

const TS_RESOLVE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
];

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function resolveRelativeTs(
  fromPath: string,
  specifier: string,
  allFiles: ReadonlySet<string>,
): { to: string; kind: WikiDependencyEdge["kind"] } {
  let base: string;
  if (specifier.startsWith("/")) {
    base = posix.normalize(specifier.slice(1));
  } else {
    base = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
  }
  if (base === ".." || base.startsWith("../")) {
    return { to: "unknown", kind: "unresolved" };
  }
  const candidates: string[] = [base];
  for (const ext of TS_RESOLVE_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
    candidates.push(posix.join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    if (allFiles.has(candidate)) return { to: candidate, kind: "local" };
  }
  return { to: "unknown", kind: "unresolved" };
}

function resolvePython(
  fromPath: string,
  specifier: string,
  allFiles: ReadonlySet<string>,
): { to: string; kind: WikiDependencyEdge["kind"] } {
  let base: string | undefined;
  if (specifier.startsWith(".")) {
    const match = specifier.match(/^(\.+)(.*)$/);
    const dots = match?.[1].length ?? 1;
    const rest = (match?.[2] ?? "").replace(/\./g, "/");
    const segments = posix.dirname(fromPath).split("/").filter(Boolean);
    if (segments.length > 0 && segments[0] === ".") segments.shift();
    for (let i = 1; i < dots; i++) {
      if (segments.length === 0) return { to: "unknown", kind: "unresolved" };
      segments.pop();
    }
    base = [...segments, ...rest.split("/").filter(Boolean)].join("/");
  } else {
    base = specifier.replace(/\./g, "/");
  }
  if (!base) return { to: "unknown", kind: "unresolved" };
  const candidates = [`${base}.py`, `${base}/__init__.py`];
  for (const candidate of candidates) {
    if (allFiles.has(candidate)) return { to: candidate, kind: "local" };
  }
  if (specifier.startsWith(".")) return { to: "unknown", kind: "unresolved" };
  return { to: specifier, kind: "external" };
}

function resolveImport(
  fromPath: string,
  specifier: string,
  allFiles: ReadonlySet<string>,
): { to: string; kind: WikiDependencyEdge["kind"] } {
  const language = languageForPath(fromPath);
  if (language === "typescript" || language === "javascript") {
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      return resolveRelativeTs(fromPath, specifier, allFiles);
    }
    return { to: specifier, kind: "external" };
  }
  if (language === "python") {
    return resolvePython(fromPath, specifier, allFiles);
  }
  return { to: "unknown", kind: "unresolved" };
}

function loadPreviousModel(text: string | null): {
  state: "used" | "missing" | "corrupt";
  model?: WikiModel;
} {
  if (text === null) return { state: "missing" };
  try {
    const parsed = JSON.parse(text) as Partial<WikiModel>;
    if (
      parsed.schemaVersion !== WIKI_SCHEMA_VERSION ||
      typeof parsed.files !== "object" ||
      parsed.files === null ||
      !Array.isArray(parsed.modules)
    ) {
      return { state: "corrupt" };
    }
    return { state: "used", model: parsed as WikiModel };
  } catch {
    return { state: "corrupt" };
  }
}

function previousEntries(model: WikiModel | undefined): Map<string, WikiFileEntry> {
  const map = new Map<string, WikiFileEntry>();
  if (!model) return map;
  for (const mod of model.modules) {
    if (!mod || !Array.isArray(mod.files)) continue;
    for (const file of mod.files) {
      if (file && typeof file.path === "string") map.set(file.path, file);
    }
  }
  return map;
}

function groupModules(entries: WikiFileEntry[]): WikiModule[] {
  const byDir = new Map<string, WikiFileEntry[]>();
  for (const entry of entries) {
    const dir = posix.dirname(entry.path);
    const list = byDir.get(dir) ?? [];
    list.push(entry);
    byDir.set(dir, list);
  }
  return [...byDir.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((directory) => ({
      directory,
      files: (byDir.get(directory) ?? []).sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
    }));
}

export interface BuildRepoWikiOptions {
  fs: WikiFs;
  /** Re-parse every file even when its hash matches the previous index. */
  force?: boolean;
}

export async function buildRepoWiki(
  options: BuildRepoWikiOptions,
): Promise<WikiBuildResult> {
  const { fs, force = false } = options;
  const listed = await fs.listFiles();
  const allFiles = [...new Set(listed.map(normalizeRepoPath).filter(Boolean))].sort();
  const allFileSet = new Set(allFiles);

  const manifestContents = new Map<string, string>();
  for (const manifest of MANIFEST_FILES) {
    if (!allFileSet.has(manifest)) continue;
    const content = await fs.readText(manifest);
    if (content !== null) manifestContents.set(manifest, content);
  }

  const techStack = detectTechStack(allFileSet, manifestContents);
  const entryResult = detectEntryPoints(allFileSet, manifestContents);

  const previous = loadPreviousModel(await fs.readText(WIKI_JSON_PATH));
  const prevByPath = previousEntries(previous.model);
  const previousPaths = new Set(prevByPath.keys());

  const sourcePaths = allFiles.filter(isParsedSource);
  const entries: WikiFileEntry[] = [];
  const filesIndex: Record<string, string> = {};
  const changedPaths: string[] = [];
  let parsedCount = 0;
  let reusedCount = 0;

  for (const path of sourcePaths) {
    const content = await fs.readText(path);
    if (content === null) continue;
    const hash = sha256(content);
    filesIndex[path] = hash;
    const prev = previous.state === "used" ? prevByPath.get(path) : undefined;
    if (!force && prev && prev.hash === hash && Array.isArray(prev.exports) && Array.isArray(prev.imports)) {
      entries.push({
        path,
        hash,
        language: prev.language,
        exports: [...prev.exports].sort(),
        imports: [...prev.imports].sort(),
      });
      reusedCount++;
      continue;
    }
    const parsed = parseSource(path, content);
    entries.push({
      path,
      hash,
      language: parsed.language,
      exports: parsed.exports,
      imports: parsed.imports,
    });
    parsedCount++;
    changedPaths.push(path);
  }

  const edges: WikiDependencyEdge[] = [];
  const external = new Set<string>();
  for (const entry of entries) {
    for (const specifier of entry.imports) {
      const resolved = resolveImport(entry.path, specifier, allFileSet);
      edges.push({
        from: entry.path,
        to: resolved.to,
        specifier,
        kind: resolved.kind,
      });
      if (resolved.kind === "external") external.add(specifier);
    }
  }
  edges.sort((a, b) =>
    a.from.localeCompare(b.from) ||
    a.specifier.localeCompare(b.specifier) ||
    a.to.localeCompare(b.to) ||
    a.kind.localeCompare(b.kind),
  );

  const modules = groupModules(entries);
  const currentPaths = new Set(entries.map((e) => e.path));
  const removed =
    previous.state === "used"
      ? [...previousPaths].filter((p) => !currentPaths.has(p)).length
      : 0;

  const externalDependencies = [...external].sort();
  const summary =
    `${modules.length} module(s), ${entries.length} source file(s). ` +
    `Entry points: ${entryResult.entryPoints.length > 0 ? entryResult.entryPoints.join(", ") : "unknown"}. ` +
    `${edges.length} dependency edge(s); external dependencies: ` +
    `${externalDependencies.length > 0 ? externalDependencies.join(", ") : "none detected"}.`;

  const model: WikiModel = {
    schemaVersion: WIKI_SCHEMA_VERSION,
    generatedBy: "dirgha-wiki",
    repo: { name: entryResult.name ?? "unknown" },
    techStack,
    modules,
    architecture: {
      entryPoints: entryResult.entryPoints,
      dependencyEdges: edges,
      externalDependencies,
      summary,
    },
    files: filesIndex,
  };
  const indexMarkdown = renderWikiMarkdown(model);
  await fs.writeText(WIKI_JSON_PATH, `${JSON.stringify(model, null, 2)}\n`);
  await fs.writeText(WIKI_MARKDOWN_PATH, indexMarkdown);

  return {
    model,
    stats: {
      total: entries.length,
      parsed: parsedCount,
      reused: reusedCount,
      removed,
      changedPaths,
      previousIndex: previous.state,
    },
    indexMarkdown,
    written: { json: WIKI_JSON_PATH, markdown: WIKI_MARKDOWN_PATH },
  };
}
