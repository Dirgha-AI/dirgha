/**
 * Manifest detection, entry points, and tech-stack inference for the
 * Repo Wiki generator. Pure static parsing over manifest text; unknown
 * fields are reported as the literal string "unknown".
 */

import { languageForPath } from "./wiki-parse.js";


export interface TechStack {
  languages: string[];
  manifests: string[];
  frameworks: string[];
  packageManager: string;
}

const FRAMEWORK_BY_DEPENDENCY: Record<string, string> = {
  react: "React",
  "react-native": "React Native",
  next: "Next.js",
  vue: "Vue",
  svelte: "Svelte",
  express: "Express",
  fastify: "Fastify",
  hono: "Hono",
  vite: "Vite",
  vitest: "Vitest",
  jest: "Jest",
  tailwindcss: "Tailwind CSS",
  prisma: "Prisma",
  "drizzle-orm": "Drizzle",
  electron: "Electron",
  "@tauri-apps/api": "Tauri",
  django: "Django",
  flask: "Flask",
  fastapi: "FastAPI",
  pytest: "pytest",
  pydantic: "Pydantic",
  sqlalchemy: "SQLAlchemy",
  numpy: "NumPy",
  pandas: "pandas",
  torch: "PyTorch",
  tokio: "Tokio",
  axum: "Axum",
  serde: "Serde",
  clap: "Clap",
};

const KNOWN_MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Gemfile",
  "composer.json",
];

const LOCKFILE_MANAGERS: Array<[string, string]> = [
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["uv.lock", "uv"],
  ["poetry.lock", "poetry"],
  ["Cargo.lock", "cargo"],
  ["go.sum", "go"],
];

function dependencyNamesFromPackageJson(content: string): string[] {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const names: string[] = [];
    for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
      const block = parsed[key];
      if (block && typeof block === "object") {
        names.push(...Object.keys(block as Record<string, unknown>));
      }
    }
    return names;
  } catch {
    return [];
  }
}

function dependencyNamesFromPythonManifest(content: string): string[] {
  const names: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^["']?([A-Za-z0-9_.-]+)/);
    if (match) names.push(match[1].toLowerCase());
  }
  const tomlDeps = content.match(/\[(?:project\.)?(?:optional-)?dependencies\][\s\S]*?(?=\n\[|$)/g) ?? [];
  for (const block of tomlDeps) {
    for (const match of block.matchAll(/["']([A-Za-z0-9_.-]+)(?:[<>=!~\[ ;]|$)/g)) {
      names.push(match[1].toLowerCase());
    }
  }
  return names;
}

function dependencyNamesFromCargoToml(content: string): string[] {
  const names: string[] = [];
  const deps = content.match(/\[(?:dev-|build-)?dependencies\][\s\S]*?(?=\n\[|$)/g) ?? [];
  for (const block of deps) {
    for (const line of block.split(/\r?\n/).slice(1)) {
      const match = line.trim().match(/^([A-Za-z0-9_-]+)\s*=/);
      if (match) names.push(match[1].toLowerCase());
    }
  }
  return names;
}

function manifestName(path: string, content: string): string | undefined {
  if (path === "package.json") {
    try {
      const parsed = JSON.parse(content) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
    } catch {
      return undefined;
    }
  }
  if (path === "pyproject.toml" || path === "Cargo.toml") {
    const section = path === "Cargo.toml" ? /\[package\][\s\S]*?(?=\n\[|$)/ : /\[project\][\s\S]*?(?=\n\[|$)/;
    const block = content.match(section)?.[0] ?? "";
    const name = block.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (name) return name[1];
  }
  return undefined;
}

export interface EntryPointResult {
  name?: string;
  entryPoints: string[];
}

/** Derive entry points from manifests plus conventional filenames. */
export function detectEntryPoints(
  files: ReadonlySet<string>,
  manifestContents: ReadonlyMap<string, string>,
): EntryPointResult {
  const found = new Set<string>();
  let name: string | undefined;

  const addCandidate = (candidate: string): void => {
    const cleaned = candidate.replace(/^\.\//, "").replace(/\\/g, "/");
    if (files.has(cleaned)) found.add(cleaned);
  };

  const pkg = manifestContents.get("package.json");
  if (pkg) {
    name = manifestName("package.json", pkg);
    try {
      const parsed = JSON.parse(pkg) as {
        main?: unknown;
        module?: unknown;
        bin?: unknown;
      };
      if (typeof parsed.main === "string") addCandidate(parsed.main);
      if (typeof parsed.module === "string") addCandidate(parsed.module);
      if (typeof parsed.bin === "string") addCandidate(parsed.bin);
      if (parsed.bin && typeof parsed.bin === "object") {
        for (const value of Object.values(parsed.bin as Record<string, unknown>)) {
          if (typeof value === "string") addCandidate(value);
        }
      }
    } catch {
      // Malformed manifest: leave entry points to conventional detection.
    }
  }
  for (const manifest of ["pyproject.toml", "Cargo.toml"]) {
    const content = manifestContents.get(manifest);
    if (content) name = name ?? manifestName(manifest, content);
  }

  for (const conventional of [
    "src/index.ts",
    "src/main.ts",
    "src/cli/main.ts",
    "src/cli/index.ts",
    "src/index.js",
    "src/main.js",
    "index.ts",
    "index.js",
    "main.py",
    "app.py",
    "src/main.py",
    "src/__main__.py",
  ]) {
    if (files.has(conventional)) found.add(conventional);
  }

  return { name, entryPoints: [...found].sort() };
}

export function detectTechStack(
  files: ReadonlySet<string>,
  manifestContents: ReadonlyMap<string, string>,
): TechStack {
  const manifests = KNOWN_MANIFESTS_FILTER(files);
  const languages = new Set<string>();
  for (const path of files) {
    const lang = languageForPath(path);
    if (lang === "typescript") languages.add("TypeScript");
    else if (lang === "javascript") languages.add("JavaScript");
    else if (lang === "python") languages.add("Python");
    else if (lang === "rust") languages.add("Rust");
    else if (lang === "go") languages.add("Go");
  }

  const dependencyNames: string[] = [];
  for (const manifest of manifests) {
    const content = manifestContents.get(manifest);
    if (!content) continue;
    if (manifest === "package.json") {
      dependencyNames.push(...dependencyNamesFromPackageJson(content));
      if (files.has("tsconfig.json")) languages.add("TypeScript");
    } else if (manifest === "pyproject.toml" || manifest === "requirements.txt") {
      dependencyNames.push(...dependencyNamesFromPythonManifest(content));
      languages.add("Python");
    } else if (manifest === "Cargo.toml") {
      dependencyNames.push(...dependencyNamesFromCargoToml(content));
      languages.add("Rust");
    } else if (manifest === "go.mod") {
      languages.add("Go");
    } else if (manifest === "Gemfile") {
      languages.add("Ruby");
    }
  }
  if (files.has("tsconfig.json")) languages.add("TypeScript");

  const frameworks = new Set<string>();
  for (const dep of dependencyNames) {
    const mapped = FRAMEWORK_BY_DEPENDENCY[dep.toLowerCase()];
    if (mapped) frameworks.add(mapped);
  }

  const packageManager =
    LOCKFILE_MANAGERS.find(([lockfile]) => files.has(lockfile))?.[1] ??
    "unknown";

  const sortedLanguages = [...languages].sort();
  const sortedFrameworks = [...frameworks].sort();
  return {
    languages: sortedLanguages.length > 0 ? sortedLanguages : ["unknown"],
    manifests,
    frameworks: sortedFrameworks.length > 0 ? sortedFrameworks : ["unknown"],
    packageManager,
  };
}

function KNOWN_MANIFESTS_FILTER(files: ReadonlySet<string>): string[] {
  return KNOWN_MANIFESTS.filter((manifest) => files.has(manifest)).sort();
}
