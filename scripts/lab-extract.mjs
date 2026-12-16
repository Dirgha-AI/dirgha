#!/usr/bin/env node
// Extract one Dirgha Lab package into a standalone staging directory.
//
// Usage:
//   node scripts/lab-extract.mjs --package <lab-contracts|lab-runtime|lab-drivers|lab-conformance>
//       [--out <dir>] [--check] [--with-dependencies]
//
// The extractor copies src, tests, README.md and a normalized tsconfig into
// <out>, rewrites monorepo-relative imports (../../lab-X/src/...) to
// @dirgha/lab-X, and writes a standalone package.json. Internal dependencies
// are staged as sibling packages under <out>/deps when --with-dependencies is
// supplied; otherwise they are reported as required externals. --check runs
// tsc --noEmit in the staged directory and prints a JSON summary.
//
// Output is deterministic (sorted records, no timestamps). The tool refuses to
// write inside the repository, never deletes the source and never creates or
// pushes a git repository.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "packages");
const EXTRACTABLE = ["lab-conformance", "lab-contracts", "lab-drivers", "lab-runtime"];
const MARKER = ".dirgha-extract.json";
const TEMP_CACHE = "D:\\Programs\\Cache\\temp";
const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts)$/;
const INTERNAL_IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])((?:\.\.\/)+)(lab-[a-z0-9-]+)\/src\/([^"']+)\2/g;
const BARE_IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"']+)\2/g;

const USAGE =
  "Usage: node scripts/lab-extract.mjs --package <lab-contracts|lab-runtime|lab-drivers|lab-conformance> --out <dir> [--check] [--with-dependencies]";

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

function fail(message) {
  console.error(`lab-extract: ${message}`);
  process.exit(2);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function parseArgs(argv) {
  const args = { pkg: null, out: null, check: false, withDependencies: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--package" && argv[index + 1] !== undefined) args.pkg = argv[(index += 1)];
    else if (arg === "--out" && argv[index + 1] !== undefined) args.out = resolve(argv[(index += 1)]);
    else if (arg === "--check") args.check = true;
    else if (arg === "--with-dependencies") args.withDependencies = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else fail(`unknown or incomplete argument: ${arg}`);
  }
  return args;
}

function normalizePath(path) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithin(child, parent) {
  const childPath = normalizePath(child);
  const parentPath = normalizePath(parent);
  return childPath === parentPath || childPath.startsWith(`${parentPath}${sep}`);
}

function defaultOut(pkg) {
  const base = process.platform === "win32" && existsSync(TEMP_CACHE) ? TEMP_CACHE : tmpdir();
  return join(base, "dirgha-extract", pkg);
}

function packageDir(name) {
  return join(PACKAGES_DIR, name);
}

const manifestCache = new Map();
function sourceManifest(name) {
  if (!manifestCache.has(name)) {
    manifestCache.set(name, readJson(join(packageDir(name), "package.json")));
  }
  return manifestCache.get(name);
}

function listTsFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => compare(left.name, right.name))) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listTsFiles(full));
    else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name)) files.push(full);
  }
  return files;
}

function packageSourceFiles(name) {
  const directory = packageDir(name);
  return [...listTsFiles(join(directory, "src")), ...listTsFiles(join(directory, "tests"))];
}

const importsCache = new Map();
function importsOf(name) {
  if (!importsCache.has(name)) {
    const dependencies = new Set();
    for (const file of packageSourceFiles(name)) {
      for (const match of readFileSync(file, "utf8").matchAll(INTERNAL_IMPORT)) dependencies.add(match[4]);
    }
    importsCache.set(name, [...dependencies].sort(compare));
  }
  return importsCache.get(name);
}

function dependencyClosure(target) {
  const seen = new Set([target]);
  const queue = [target];
  while (queue.length > 0) {
    const name = queue.shift();
    for (const dependency of importsOf(name)) {
      if (!seen.has(dependency)) {
        seen.add(dependency);
        queue.push(dependency);
      }
    }
  }
  return [...seen].filter((name) => name !== target).sort(compare);
}

function prepareOut(out, pkg) {
  if (!existsSync(out)) {
    mkdirSync(out, { recursive: true });
    return;
  }
  if (!lstatSync(out).isDirectory()) fail(`--out is not a directory: ${out}`);
  const entries = readdirSync(out);
  if (entries.length === 0) return;
  let marker = null;
  try {
    marker = readJson(join(out, MARKER));
  } catch {
    marker = null;
  }
  if (marker === null || marker.tool !== "lab-extract" || marker.package !== pkg) {
    fail(`refusing to overwrite non-empty directory without a matching ${MARKER}: ${out}`);
  }
  for (const entry of entries) {
    const full = join(out, entry);
    if (lstatSync(full).isSymbolicLink()) unlinkSync(full);
    else rmSync(full, { recursive: true, force: true });
  }
}

function copyTree(source, destination) {
  if (!existsSync(source)) return false;
  cpSync(source, destination, { recursive: true });
  return true;
}

function linkDir(target, linkPath) {
  if (pathExists(linkPath)) return;
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(resolve(target), linkPath, process.platform === "win32" ? "junction" : "dir");
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function portableRelative(from, to) {
  const rel = relative(from, to).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function stagedLocation(name, context) {
  return name === context.target ? context.out : join(context.out, "deps", name);
}

function checkPaths(name, destination, context) {
  const paths = {};
  const imported = [...(context.importsByPackage.get(name) ?? [])].sort(compare);
  for (const dependency of imported) {
    const target = context.staged.has(dependency)
      ? join(stagedLocation(dependency, context), "src", "index.ts")
      : join(PACKAGES_DIR, dependency, "src", "index.ts");
    paths[`@dirgha/${dependency}`] = [portableRelative(destination, target)];
  }
  return paths;
}

function standaloneManifest(name, context) {
  const source = sourceManifest(name);
  const dependencies = importsOf(name).filter((dependency) => context.staged.has(dependency));
  const manifest = {
    name: `@dirgha/${name}`,
    version: source.version,
    description: source.description,
    private: true,
    license: "Apache-2.0",
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    scripts: {
      typecheck: "tsc -p tsconfig.json --noEmit",
      test: "vitest run tests",
    },
  };
  if (dependencies.length > 0) {
    const base = name === context.target ? "./deps" : "..";
    manifest.dependencies = Object.fromEntries(
      dependencies.map((dependency) => [`@dirgha/${dependency}`, `file:${base}/${dependency}`]),
    );
  }
  return manifest;
}

function standaloneTsconfig(name, destination, context) {
  const source = readJson(join(packageDir(name), "tsconfig.json"));
  const compilerOptions = { ...(source.compilerOptions ?? {}) };
  for (const key of ["incremental", "tsBuildInfoFile", "composite", "rootDir", "outDir", "baseUrl", "paths"]) {
    delete compilerOptions[key];
  }
  compilerOptions.outDir = "dist";
  compilerOptions.noEmit = true;
  if (context.check) {
    // External packages are type-checked from the repository, outside <out>,
    // so a single rootDir cannot contain the program.
    compilerOptions.baseUrl = ".";
    compilerOptions.paths = checkPaths(name, destination, context);
  } else {
    compilerOptions.rootDir = ".";
  }
  return {
    compilerOptions,
    include: ["src/**/*.ts", "tests/**/*.ts"],
    exclude: ["node_modules", "dist"],
  };
}

function stagePackage(name, destination, context) {
  const source = packageDir(name);
  mkdirSync(destination, { recursive: true });
  context.importsByPackage.set(name, new Set());

  copyTree(join(source, "src"), join(destination, "src"));
  copyTree(join(source, "tests"), join(destination, "tests"));
  const readme = join(source, "README.md");
  if (existsSync(readme)) cpSync(readme, join(destination, "README.md"));

  for (const file of [...listTsFiles(join(destination, "src")), ...listTsFiles(join(destination, "tests"))]) {
    const text = readFileSync(file, "utf8");
    const record = portableRelative(destination, file);
    const rewritten = text.replace(INTERNAL_IMPORT, (whole, prefix, quote, dots, dependency, rest) => {
      context.rewrites.push({
        package: name,
        file: record,
        from: `${dots}${dependency}/src/${rest}`,
        to: `@dirgha/${dependency}`,
      });
      context.importsByPackage.get(name).add(dependency);
      if (!context.staged.has(dependency)) context.externals.add(dependency);
      return `${prefix}${quote}@dirgha/${dependency}${quote}`;
    });
    if (rewritten !== text) writeFileSync(file, rewritten, "utf8");
  }

  writeFileSync(join(destination, "package.json"), `${JSON.stringify(standaloneManifest(name, context), null, 2)}\n`, "utf8");
  writeFileSync(join(destination, "tsconfig.json"), `${JSON.stringify(standaloneTsconfig(name, destination, context), null, 2)}\n`, "utf8");
}

function linkStagedDependencies(context, dependencies) {
  for (const dependency of dependencies) {
    linkDir(join(context.out, "deps", dependency), join(context.out, "node_modules", "@dirgha", dependency));
  }
  for (const name of dependencies) {
    for (const dependency of importsOf(name)) {
      if (!context.staged.has(dependency)) continue;
      linkDir(
        join(context.out, "deps", dependency),
        join(context.out, "deps", name, "node_modules", "@dirgha", dependency),
      );
    }
  }
}

function topLevelName(specifier) {
  if (!specifier.startsWith("@")) return specifier.split("/")[0];
  return specifier.split("/").slice(0, 2).join("/");
}

function linkCheckModules(context) {
  const modules = join(context.out, "node_modules");
  const types = join(ROOT, "node_modules", "@types");
  if (existsSync(types)) linkDir(types, join(modules, "@types"));
  const specifiers = new Set();
  for (const file of [...listTsFiles(join(context.out, "src")), ...listTsFiles(join(context.out, "tests"))]) {
    for (const match of readFileSync(file, "utf8").matchAll(BARE_IMPORT)) {
      const specifier = match[3];
      if (!specifier.startsWith(".") && !specifier.startsWith("node:")) specifiers.add(specifier);
    }
  }
  for (const specifier of [...specifiers].sort(compare)) {
    const name = topLevelName(specifier);
    if (name.startsWith("@dirgha/")) continue;
    const target = join(ROOT, "node_modules", name);
    if (existsSync(target)) linkDir(target, join(modules, name));
  }
}

function runCheck(context) {
  linkCheckModules(context);
  const tsc = join(ROOT, "node_modules", "typescript", "lib", "tsc.js");
  if (!existsSync(tsc)) return [`typescript compiler not found: ${tsc}`];
  const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noEmit"], {
    cwd: context.out,
    encoding: "utf8",
    timeout: 180_000,
  });
  const errors = [];
  if (result.error) errors.push(String(result.error.message ?? result.error));
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  errors.push(...output);
  if (result.status !== 0 && output.length === 0 && !result.error) {
    errors.push(`tsc exited with status ${String(result.status)}`);
  }
  return errors;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.pkg === null) fail(`--package is required. ${USAGE}`);
  if (!EXTRACTABLE.includes(args.pkg)) {
    fail(`unknown package: ${args.pkg} (expected one of ${EXTRACTABLE.join(", ")})`);
  }
  const out = args.out ?? defaultOut(args.pkg);
  if (isWithin(out, ROOT)) fail(`refusing --out inside the repository: ${out}`);
  if (isWithin(ROOT, out)) fail(`refusing --out that contains the repository: ${out}`);
  prepareOut(out, args.pkg);

  const context = {
    target: args.pkg,
    out,
    check: args.check,
    staged: new Set([args.pkg]),
    externals: new Set(),
    rewrites: [],
    importsByPackage: new Map(),
  };
  const dependencies = args.withDependencies ? dependencyClosure(args.pkg) : [];
  context.staged = new Set([args.pkg, ...dependencies]);

  stagePackage(args.pkg, out, context);
  for (const dependency of dependencies) {
    stagePackage(dependency, join(out, "deps", dependency), context);
  }
  if (args.withDependencies) linkStagedDependencies(context, dependencies);
  writeFileSync(join(out, MARKER), `${JSON.stringify({ tool: "lab-extract", package: args.pkg }, null, 2)}\n`, "utf8");

  const rewritten = context.rewrites
    .slice()
    .sort((left, right) =>
      compare(left.package, right.package) || compare(left.file, right.file) || compare(left.from, right.from)
    );
  const externals = [...context.externals].sort(compare);

  if (!args.check) {
    console.log(`Extracted @dirgha/${args.pkg} -> ${out}`);
    console.log(`Staged dependencies: ${dependencies.length === 0 ? "none" : dependencies.join(", ")}`);
    console.log(`Rewritten imports: ${rewritten.length}`);
    console.log(`Required externals: ${externals.length === 0 ? "none" : externals.join(", ")}`);
    return;
  }

  const errors = runCheck(context);
  const summary = {
    ok: errors.length === 0,
    package: args.pkg,
    out,
    rewritten,
    externals,
    errors,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
}

try {
  main();
} catch (error) {
  console.error(`lab-extract: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
