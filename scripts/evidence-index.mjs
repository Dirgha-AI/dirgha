#!/usr/bin/env node
/**
 * evidence-index.mjs — map every doc to the tests that back it (UN11).
 *
 * A claim is only as good as its evidence pointer. This script walks
 * docs/**\/*.md, finds the test files that reference each doc (by path, by
 * basename, or through an explicit `<!-- evidence: path -->` marker), and
 * renders docs/EVIDENCE-INDEX.md. Docs with no test are listed as orphans
 * instead of being silently omitted.
 *
 * Broken evidence pointers (a marker naming a missing file or a non-test
 * path) are reported and fail --check: a pointer that resolves to nothing is
 * worse than no pointer. The optional `maxOrphans` in the config ratchets the
 * orphan count so it can fall but not grow.
 *
 * --check gates invariants, not bytes. It fails on a broken evidence pointer,
 * an orphan count over budget, or a committed index row that points at a doc
 * or test file that no longer exists. Counts and rows that lag the tree (a
 * new test file, a doc that gained a test) print a note and exit 0; run
 * --write to refresh them.
 *
 * The last-commit column is opt-in (`--with-commits`) and never written to the
 * index: commit SHAs change on every merge or rebase, so a checked-in column
 * of them makes --check fail after any merge and cannot be a CI gate.
 *
 * Matching rules for a doc `docs/lab/FOO.md`:
 *   - a test file mentions `docs/lab/FOO.md` in its source;
 *   - a test file mentions `FOO.md` or is named after `FOO` (stems shorter
 *     than 5 characters and generic names such as README are skipped);
 *   - the doc itself links to a test file or carries
 *     `<!-- evidence: path/to.test.ts -->`.
 *
 * Test files are JS/TS `*.test.*` / `*.spec.*` files, Rust integration tests
 * under a `tests/` directory, and Python `test_*.py` files.
 *
 * Exclusions live in docs/evidence-index.config.json as
 * `{ "exclude": [{ "glob": "docs/release/**", "reason": "..." }] }`: records
 * such as release notes and ADRs are documentation, not feature claims.
 *
 * Usage:
 *   node scripts/evidence-index.mjs                # print the index
 *   node scripts/evidence-index.mjs --write        # write docs/EVIDENCE-INDEX.md
 *   node scripts/evidence-index.mjs --check        # fail on broken pointer, orphan budget or missing entry target
 *   node scripts/evidence-index.mjs --with-commits # add the last-commit column (local only)
 *
 * Exit codes: 0 ok, 1 broken pointer, orphan budget exceeded, index missing,
 * an index entry pointing at a missing file or unreadable config, 2 usage
 * error. Apache-2.0.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskCodeFences } from "./docs-truth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
export const INDEX_PATH = "docs/EVIDENCE-INDEX.md";
const CONFIG_PATH = "docs/evidence-index.config.json";
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv"]);
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mjs|js|cjs|mts)$|(^|\/)tests?\/[^/]+\.(rs|py)$|(^|\/)test_[^/]+\.py$/;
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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `stem.md` mentioned as its own filename, not inside `store-ha-design.md`. */
function mentionsStem(source, stem) {
  const escaped = escapeRegExp(stem.toLowerCase());
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}\\.md\\b`).test(source);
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
  if (!fs.existsSync(configPath)) return { exclude: [], maxOrphans: null };
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const exclude = Array.isArray(parsed.exclude) ? parsed.exclude : [];
  const maxOrphans =
    parsed.maxOrphans === undefined || parsed.maxOrphans === null
      ? null
      : Number(parsed.maxOrphans);
  if (maxOrphans !== null && (!Number.isInteger(maxOrphans) || maxOrphans < 0)) {
    throw new Error(`${CONFIG_PATH}: maxOrphans must be a non-negative integer`);
  }
  return {
    exclude: exclude.map((entry) =>
      typeof entry === "string" ? { glob: entry, reason: "" } : entry,
    ),
    maxOrphans,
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
 * Collect evidence pointers from one doc. Pointers are repo-root relative;
 * a leading "./" is tolerated. A pointer that names a missing file or a
 * non-test path is a problem, not a silent omission.
 */
function evidencePointers(root, doc, docText, problems) {
  const tests = new Set();
  const masked = maskCodeFences(docText);
  for (const match of masked.matchAll(/<!--\s*evidence:\s*([^>]*?)\s*-->/g)) {
    for (const raw of match[1].split(/[\s,]+/)) {
      if (!raw) continue;
      const value = path.posix.normalize(raw.replace(/^\.\//, ""));
      if (!TEST_FILE.test(value)) {
        problems.push({ doc, value, reason: "not a test file path" });
      } else if (!fs.existsSync(path.join(root, value))) {
        problems.push({ doc, value, reason: "test file does not exist" });
      } else {
        tests.add(value);
      }
    }
  }
  for (const match of masked.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split("#")[0];
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(doc), target),
    );
    if (TEST_FILE.test(resolved) && fs.existsSync(path.join(root, resolved))) tests.add(resolved);
  }
  return tests;
}

/**
 * Build the index.
 * @returns {{ entries: Array<{doc: string, tests: string[], lastCommit: string|null, excluded?: string}>, testCount: number, problems: Array<{doc: string, value: string, reason: string}>, maxOrphans: number|null }}
 */
export function buildEvidenceIndex({ root = DEFAULT_ROOT, useGit = true } = {}) {
  const config = loadConfig(root);
  const docs = listDocs(root);
  const testFiles = listTestFiles(root);
  const testSources = new Map(
    testFiles.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8").toLowerCase()]),
  );
  const problems = [];

  const entries = docs.map((doc) => {
    const excluded = config.exclude.find((entry) => globToRegExp(String(entry.glob)).test(doc));
    if (excluded) {
      return { doc, tests: [], lastCommit: null, excluded: excluded.reason || "excluded" };
    }
    const docText = fs.readFileSync(path.join(root, doc), "utf8");
    const docRelative = doc.toLowerCase();
    const stem = path.posix.basename(doc, ".md");
    const stemUsable = stem.length >= 5 && !GENERIC_STEMS.has(stem);
    const tests = evidencePointers(root, doc, docText, problems);

    for (const file of testFiles) {
      const source = testSources.get(file) ?? "";
      const fileBase = path.posix.basename(file).toLowerCase();
      if (source.includes(docRelative)) {
        tests.add(file);
        continue;
      }
      if (!stemUsable) continue;
      if (mentionsStem(source, stem) || fileBase.includes(stem.toLowerCase())) {
        tests.add(file);
      }
    }

    return {
      doc,
      tests: [...tests].sort(),
      lastCommit: lastCommit(root, doc, useGit),
    };
  });

  return { entries, testCount: testFiles.length, problems, maxOrphans: config.maxOrphans };
}

/** Orphan docs: included entries with no test. */
export function countOrphans(entries) {
  return entries.filter((entry) => entry.excluded === undefined && entry.tests.length === 0).length;
}

/** Parse the committed index's table rows: doc path -> listed test paths. */
export function parseCommittedIndex(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|(.*)\|\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      doc: match[1],
      tests: [...match[2].matchAll(/`([^`]+)`/g)].map((found) => found[1]),
    });
  }
  return rows;
}

/**
 * Invariant check on a committed index: every doc row and every test pointer
 * it lists must exist in the tree. Rows missing from the index are stale
 * content, not a broken pointer.
 */
export function indexEntryProblems({ root, text }) {
  const problems = [];
  for (const row of parseCommittedIndex(text)) {
    if (!fs.existsSync(path.join(root, row.doc))) {
      problems.push({ entry: row.doc, value: row.doc, reason: "index entry points at a missing doc" });
    }
    for (const testFile of row.tests) {
      if (!fs.existsSync(path.join(root, testFile))) {
        problems.push({
          entry: row.doc,
          value: testFile,
          reason: "index entry points at a missing test file",
        });
      }
    }
  }
  return problems;
}

/**
 * Deterministic markdown rendering: same tree in, same bytes out. The
 * last-commit column is only rendered on request because it is not stable
 * across merges.
 */
export function renderEvidenceIndex({
  entries,
  testCount,
  problems = [],
  maxOrphans = null,
  includeCommits = false,
}) {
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
    `- Orphans (no test found): ${orphans.length}${maxOrphans === null ? "" : ` (budget ${maxOrphans})`}`,
    `- Excluded records: ${entries.length - included.length}`,
    `- Broken evidence pointers: ${problems.length}`,
    "",
  ];
  lines.push(
    includeCommits ? "| Doc | Tests | Last commit |" : "| Doc | Tests |",
    includeCommits ? "|---|---|---|" : "|---|---|",
  );
  for (const entry of included) {
    const tests = entry.tests.length > 0 ? entry.tests.map((file) => `\`${file}\``).join("<br>") : "**orphan**";
    lines.push(
      includeCommits
        ? `| \`${entry.doc}\` | ${tests} | ${entry.lastCommit ?? "n/a"} |`
        : `| \`${entry.doc}\` | ${tests} |`,
    );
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
  lines.push("", "## Broken evidence pointers", "");
  if (problems.length === 0) {
    lines.push("None.");
  } else {
    for (const problem of problems) {
      lines.push(`- \`${problem.doc}\`: \`${problem.value}\` — ${problem.reason}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let mode = "print";
  let includeCommits = false;
  let gitDisabled = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--write") mode = "write";
    else if (arg === "--check") mode = "check";
    else if (arg === "--with-commits") includeCommits = true;
    else if (arg === "--no-git") gitDisabled = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node scripts/evidence-index.mjs [--root <dir>] [--write|--check] [--with-commits] [--no-git]\n");
      return 0;
    } else {
      process.stderr.write(`evidence-index: unknown argument: ${arg}\n`);
      return 2;
    }
  }
  const useGit = includeCommits && !gitDisabled;

  let report;
  try {
    report = buildEvidenceIndex({ root, useGit });
  } catch (error) {
    process.stderr.write(`evidence-index: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const rendered = renderEvidenceIndex({ ...report, includeCommits });
  const problems = [...report.problems].sort(
    (a, b) => a.doc.localeCompare(b.doc) || a.value.localeCompare(b.value),
  );
  const orphans = countOrphans(report.entries);

  const outPath = path.join(root, INDEX_PATH);
  if (mode === "write") {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered);
    process.stdout.write(`evidence-index: wrote ${INDEX_PATH}\n`);
    for (const problem of problems) {
      process.stderr.write(`evidence-index: warning: ${problem.doc}: ${problem.value} (${problem.reason})\n`);
    }
    return 0;
  }
  if (mode === "check") {
    let failed = false;
    for (const problem of problems) {
      process.stderr.write(`evidence-index: broken pointer: ${problem.doc}: ${problem.value} (${problem.reason})\n`);
      failed = true;
    }
    if (report.maxOrphans !== null && orphans > report.maxOrphans) {
      process.stderr.write(
        `evidence-index: ${orphans} orphans exceed the budget of ${report.maxOrphans}; add a test or raise the budget with the owner\n`,
      );
      failed = true;
    }
    const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : null;
    if (current === null) {
      process.stderr.write(`evidence-index: ${INDEX_PATH} is missing; run --write\n`);
      failed = true;
    } else {
      for (const problem of indexEntryProblems({ root, text: current })) {
        process.stderr.write(
          `evidence-index: ${problem.reason}: ${problem.entry} -> ${problem.value}\n`,
        );
        failed = true;
      }
    }
    if (failed) return 1;
    const lagging = current !== rendered;
    if (lagging) {
      process.stderr.write(
        `evidence-index: note: ${INDEX_PATH} lags the tree (counts or rows differ); run --write to refresh\n`,
      );
    }
    process.stdout.write(
      `evidence-index: ${INDEX_PATH} ok (${orphans} orphans, ${report.testCount} test files scanned)${lagging ? "; index lags the tree" : ""}\n`,
    );
    return 0;
  }
  process.stdout.write(rendered);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
