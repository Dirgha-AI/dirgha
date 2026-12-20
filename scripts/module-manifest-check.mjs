#!/usr/bin/env node
/**
 * module-manifest-check.mjs — every module has docs and tests, or is gated (UN11).
 *
 * Reads the shipped module registry (profiles/modules.json by default) and,
 * for each module entry, looks for documentation and test evidence in the
 * repository:
 *   - docs: README.md or docs/**\/*.md mentioning the module name;
 *   - tests: test files whose path or source mentions the module name, plus
 *     every test under src/modules/<name>/.
 * An entry may declare its own `docs` / `tests` arrays, or be marked
 * `"gated": true` (with a `gatedReason`) when it is intentionally not shipped
 * as a working module yet. A module with no docs or no tests and no gate is an
 * error: the manifest must not advertise more than evidence supports.
 *
 * The manifest itself must be honest: duplicate module names are rejected,
 * every explicitly listed doc/test path must exist (a missing path is a
 * problem, not silently dropped), and a gated module must say why.
 *
 * Usage:
 *   node scripts/module-manifest-check.mjs [--root <dir>] [--manifest <path>] [--json]
 *
 * Exit codes: 0 every module is backed or gated, 1 a module is missing
 * evidence, 2 usage error. Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
export const DEFAULT_MANIFEST = "profiles/modules.json";
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv"]);
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mjs|js|cjs|mts)$/;

function walk(root, relativeDir, predicate, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = path.posix.join(relativeDir.split(path.sep).join(path.posix.sep), entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      walk(root, rel, predicate, out);
    } else if (entry.isFile() && predicate(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function namePattern(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`, "i");
}

/** Existing files from an explicit list; the rest are returned as missing. */
function splitListed(root, listed) {
  const present = [];
  const missing = [];
  for (const file of listed) {
    (fs.existsSync(path.join(root, String(file))) ? present : missing).push(String(file));
  }
  return { present: present.sort(), missing: missing.sort() };
}

/**
 * Check every module in the manifest.
 * @returns {{ manifest: string, modules: Array<{name: string, docs: string[], tests: string[], gated: boolean, gatedReason?: string, problems: string[], ok: boolean}> }}
 */
export function checkModuleManifest({ root = DEFAULT_ROOT, manifestPath = DEFAULT_MANIFEST } = {}) {
  const absoluteManifest = path.resolve(root, manifestPath);
  const parsed = JSON.parse(fs.readFileSync(absoluteManifest, "utf8"));
  const modules = Array.isArray(parsed) ? parsed : parsed.modules;
  if (!Array.isArray(modules)) {
    throw new Error(`${manifestPath}: expected an array or { "modules": [...] }`);
  }
  const seen = new Set();
  for (const entry of modules) {
    const name = String(entry?.name ?? "");
    if (name !== "" && seen.has(name)) {
      throw new Error(`${manifestPath}: duplicate module name: ${name}`);
    }
    seen.add(name);
  }

  const docFiles = [
    ...(fs.existsSync(path.join(root, "README.md")) ? ["README.md"] : []),
    ...walk(root, "docs", (rel) => rel.endsWith(".md"), []),
  ];
  const testFiles = walk(root, ".", (rel) => TEST_FILE.test(rel), []);
  const docTexts = new Map(docFiles.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));
  const testTexts = new Map(testFiles.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));

  const results = modules.map((entry) => {
    const name = String(entry.name ?? "");
    if (name === "") throw new Error(`${manifestPath}: module entry without a name`);
    const pattern = namePattern(name);
    const gated = entry.gated === true || entry.status === "gated";
    const gatedReason = entry.gatedReason ?? entry.statusReason;
    const problems = [];

    const listedDocs = Array.isArray(entry.docs) ? splitListed(root, entry.docs) : null;
    const listedTests = Array.isArray(entry.tests) ? splitListed(root, entry.tests) : null;
    if (listedDocs) {
      for (const file of listedDocs.missing) problems.push(`listed docs path does not exist: ${file}`);
    }
    if (listedTests) {
      for (const file of listedTests.missing) problems.push(`listed tests path does not exist: ${file}`);
    }
    const docs = listedDocs
      ? listedDocs.present
      : docFiles.filter((file) => pattern.test(docTexts.get(file) ?? ""));
    const tests = listedTests
      ? listedTests.present
      : testFiles.filter((file) => pattern.test(file) || pattern.test(testTexts.get(file) ?? ""));

    if (gated && !gatedReason) problems.push("gated module without a gatedReason");

    return {
      name,
      docs: [...docs].sort(),
      tests: [...tests].sort(),
      gated,
      ...(gatedReason ? { gatedReason: String(gatedReason) } : {}),
      problems,
      ok: problems.length === 0 && (gated || (docs.length > 0 && tests.length > 0)),
    };
  });

  return { manifest: manifestPath, modules: results };
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let manifestPath = DEFAULT_MANIFEST;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--manifest") manifestPath = argv[++i];
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node scripts/module-manifest-check.mjs [--root <dir>] [--manifest <path>] [--json]\n");
      return 0;
    } else {
      process.stderr.write(`module-manifest-check: unknown argument: ${arg}\n`);
      return 2;
    }
  }

  let report;
  try {
    report = checkModuleManifest({ root, manifestPath });
  } catch (error) {
    process.stderr.write(
      `module-manifest-check: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`module-manifest: ${report.manifest} (${report.modules.length} modules)\n`);
    for (const module of report.modules) {
      if (!module.ok) {
        const reasons = [];
        if (module.docs.length === 0) reasons.push("missing docs");
        if (module.tests.length === 0) reasons.push("missing tests");
        reasons.push(...module.problems);
        process.stdout.write(`FAIL   ${module.name}  ${reasons.join("; ")}\n`);
      } else if (module.gated) {
        process.stdout.write(`gated  ${module.name}  ${module.gatedReason}\n`);
      } else {
        process.stdout.write(`ok     ${module.name}  docs=${module.docs.length} tests=${module.tests.length}\n`);
      }
    }
  }
  return report.modules.every((module) => module.ok) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
