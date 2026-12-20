#!/usr/bin/env node
/**
 * evidence-index.mjs — map every doc to the tests that back it (UN11).
 *
 * A claim is only as good as its evidence pointer. This script walks
 * docs/**\/*.md, finds the test files that reference each doc (by path, by
 * basename, or through an explicit `<!-- evidence: path -->` marker), records
 * the last commit that touched the doc, and renders docs/EVIDENCE-INDEX.md.
 * Docs with no test are listed as orphans instead of being silently omitted.
 *
 * Matching rules for a doc `docs/lab/FOO.md`:
 *   - a test file mentions `docs/lab/FOO.md` in its source;
 *   - a test file mentions `FOO.md` or is named after `FOO` (stems shorter
 *     than 5 characters and generic names such as README are skipped);
 *   - the doc itself links to a test file or carries
 *     `<!-- evidence: path/to.test.ts -->`.
 *
 * Exclusions live in docs/evidence-index.config.json as
 * `{ "exclude": [{ "glob": "docs/release/**", "reason": "..." }] }`: records
 * such as release notes and ADRs are documentation, not feature claims.
 *
 * Usage:
 *   node scripts/evidence-index.mjs            # print the index to stdout
 *   node scripts/evidence-index.mjs --write    # write docs/EVIDENCE-INDEX.md
 *   node scripts/evidence-index.mjs --check    # fail if the file is stale
 *   node scripts/evidence-index.mjs --no-git   # omit commits (fixtures)
 *
 * Exit codes: 0 ok / index current, 1 stale index or unreadable config,
 * 2 usage error. Apache-2.0.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
export const INDEX_PATH = "docs/EVIDENCE-INDEX.md";
const CONFIG_PATH = "docs/evidence-index.config.json";
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv"]);
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mjs|js|cjs|mts)$/;
const GENERIC_STEMS = new Set([
  "README",
  "index",
  "OVERVIEW",
  "NOTES",
  "SUMMARY",
  "ARCHITECTURE",
  "AGENTS",
  "CHANGELOG",
]);

function walk(root, relativeDir, predicate, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") && entry.isDirectory()) continue;
    const rel = path.posix.join(relativeDir.split(path.sep).join(path.posix.sep), entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, rel, predicate, out);
    } else if (entry.isFile() && predicate(rel)) {
      out.push(rel);
    }
  }
  return out;
}

/** Feature docs under docs/, excluding the generated index itself. */
export function listDocs(root = DEFAULT_ROOT) {
  return walk(root, "docs", (rel) => rel.endsWith(".md") && rel !== INDEX_PATH, []).sort();
}

/** Every test file in the repository, root-relative and sorted. */
export function listTestFiles(root = DEFAULT_ROOT) {
  return walk(root, ".", (rel) => TEST_FILE.test(rel), []).sort();
}

function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if ("\\^$.|?+()[]{}".includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`${out}$`);
}

function loadConfig(root) {
  const configPath = path.join(root, CONFIG_PATH);
  if (!fs.existsSync(configPath)) return { exclude: [] };
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const exclude = Array.isArray(parsed.exclude) ? parsed.exclude : [];
  return {
    exclude: exclude.map((entry) =>
      typeof entry === "string" ? { glob: entry, reason: "" } : entry,
    ),
  };
}

function isExcluded(rel, exclude) {
  return exclude.some((entry) => globToRegExp(String(entry.glob)).test(rel));
}

function lastCommit(root, rel, useGit) {
  if (!useGit) return null;
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%h%x09%cs", "--", rel], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Build the index.
 * @returns {{ entries: Array<{doc: string, tests: string[], lastCommit: string|null, excluded?: string}>, testCount: number }}
 */
export function buildEvidenceIndex({ root = DEFAULT_ROOT, useGit = true } = {}) {
  const config = loadConfig(root);
  const docs = listDocs(root);
  const testFiles = listTestFiles(root);
  const testSources = new Map(
    testFiles.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8").toLowerCase()]),
  );

  const entries = docs.map((doc) => {
    const excluded = config.exclude.find((entry) => globToRegExp(String(entry.glob)).test(doc));
    if (excluded) {
      return { doc, tests: [], lastCommit: null, excluded: excluded.reason || "excluded" };
    }
    const docText = fs.readFileSync(path.join(root, doc), "utf8");
    const docRelative = doc.toLowerCase();
    const stem = path.posix.basename(doc, ".md");
    const stemUsable = stem.length >= 5 && !GENERIC_STEMS.has(stem);
    const tests = new Set();

    for (const match of docText.matchAll(/<!--\s*evidence:\s*([^>]*?)\s*-->/g)) {
      for (const value of match[1].split(/[\s,]+/)) {
        if (value && TEST_FILE.test(value)) tests.add(value.replace(/^\.\//, ""));
      }
    }
    for (const match of docText.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1].split("#")[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(doc), target),
      );
      if (TEST_FILE.test(resolved)) tests.add(resolved);
    }

    for (const file of testFiles) {
      const source = testSources.get(file) ?? "";
      const fileBase = path.posix.basename(file).toLowerCase();
      if (source.includes(docRelative)) {
        tests.add(file);
        continue;
      }
      if (!stemUsable) continue;
      if (source.includes(`${stem.toLowerCase()}.md`) || fileBase.includes(stem.toLowerCase())) {
        tests.add(file);
      }
    }

    return {
      doc,
      tests: [...tests].filter((file) => fs.existsSync(path.join(root, file))).sort(),
      lastCommit: lastCommit(root, doc, useGit),
    };
  });

  return { entries, testCount: testFiles.length };
}

/** Deterministic markdown rendering: same tree in, same bytes out. */
export function renderEvidenceIndex({ entries, testCount }) {
  const included = entries.filter((entry) => entry.excluded === undefined);
  const orphans = included.filter((entry) => entry.tests.length === 0);
  const lines = [
    "# Evidence index",
    "",
    "Generated by `node scripts/evidence-index.mjs --write` and checked by",
    "`node scripts/evidence-index.mjs --check`. Do not edit by hand: regenerate",
    "after moving a doc or adding a test.",
    "",
    `- Docs indexed: ${included.length}`,
    `- Test files scanned: ${testCount}`,
    `- Docs with at least one test: ${included.length - orphans.length}`,
    `- Orphans (no test found): ${orphans.length}`,
    `- Excluded records: ${entries.length - included.length}`,
    "",
    "| Doc | Tests | Last commit |",
    "|---|---|---|",
  ];
  for (const entry of included) {
    const tests = entry.tests.length > 0 ? entry.tests.map((file) => `\`${file}\``).join("<br>") : "**orphan**";
    lines.push(`| \`${entry.doc}\` | ${tests} | ${entry.lastCommit ?? "n/a"} |`);
  }
  lines.push("", "## Orphans (feature doc without a test)", "");
  if (orphans.length === 0) {
    lines.push("None.");
  } else {
    for (const entry of orphans) lines.push(`- \`${entry.doc}\``);
  }
  lines.push("", "## Excluded records", "");
  const excluded = entries.filter((entry) => entry.excluded !== undefined);
  if (excluded.length === 0) {
    lines.push("None.");
  } else {
    for (const entry of excluded) lines.push(`- \`${entry.doc}\` — ${entry.excluded}`);
  }
  lines.push("");
  return lines.join("\n");
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let mode = "print";
  let useGit = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--write") mode = "write";
    else if (arg === "--check") mode = "check";
    else if (arg === "--no-git") useGit = false;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node scripts/evidence-index.mjs [--root <dir>] [--write|--check] [--no-git]\n");
      return 0;
    } else {
      process.stderr.write(`evidence-index: unknown argument: ${arg}\n`);
      return 2;
    }
  }

  let rendered;
  try {
    rendered = renderEvidenceIndex(buildEvidenceIndex({ root, useGit }));
  } catch (error) {
    process.stderr.write(`evidence-index: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const outPath = path.join(root, INDEX_PATH);
  if (mode === "write") {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered);
    process.stdout.write(`evidence-index: wrote ${INDEX_PATH}\n`);
    return 0;
  }
  if (mode === "check") {
    const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : null;
    if (current !== rendered) {
      process.stderr.write(
        `evidence-index: ${INDEX_PATH} is ${current === null ? "missing" : "stale"}; run --write\n`,
      );
      return 1;
    }
    process.stdout.write(`evidence-index: ${INDEX_PATH} is current\n`);
    return 0;
  }
  process.stdout.write(rendered);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
