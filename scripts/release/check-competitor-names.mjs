#!/usr/bin/env node
/**
 * check-competitor-names.mjs — neutral-name gate for shipped files.
 *
 * Greps tracked files (or, when the root is not a git work tree, all regular
 * files under the root) for product/competitor names loaded from a local
 * denylist file. No names are hardcoded in this script: the list lives in
 * `scripts/release/names.denylist.txt` (internal release tooling, not product
 * copy). Matching is case-sensitive whole-word/whole-phrase so ordinary code
 * identifiers only match when capitalised as a product name; entries are
 * separated by newlines and `#` starts a comment.
 *
 * Hits are reported as `file:line: term`. Hits in internal / non-shipped paths
 * (release tooling and docs, tests/fixtures, changelog, legal attribution
 * notices) are reported as non-shipped and do not fail the gate. Any hit in a
 * shipped path exits 1.
 *
 * Usage:
 *   node scripts/release/check-competitor-names.mjs [options]
 *     --root <dir>          project root (default: repository root)
 *     --denylist <file>     denylist text file (default: scripts/release/names.denylist.txt)
 *     --json                emit machine-readable JSON to stdout
 *     --include-internal    also fail on hits in non-shipped paths
 *     --help                show this help
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
export const DEFAULT_DENYLIST = path.join(SCRIPT_DIR, "names.denylist.txt");

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "coverage",
  ".venv",
  "__pycache__",
  "sbom",
  ".dirgha",
]);

const NON_SHIPPED_PATTERNS = [
  /^scripts\/release\//,
  /^docs\/release\//,
  /^changelog\//,
  /^CHANGELOG\.md$/,
  /^THIRD_PARTY_NOTICES\.md$/,
  /^CREDITS\.md$/,
  /^NOTICE$/,
  /^LICENSE$/,
  /^CONTRIBUTORS\.md$/,
  /(^|\/)(?:__tests__|__fixtures__|fixtures|test|tests)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /\.test\.py$/,
];

export function isNonShipped(rel) {
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return NON_SHIPPED_PATTERNS.some((re) => re.test(normalized));
}

/** Loads denylist terms from a local file (comments and blank lines skipped). */
export function loadDenylist(file) {
  const text = fs.readFileSync(file, "utf8");
  const terms = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    terms.push(trimmed);
  }
  return [...new Set(terms)];
}

export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Whole-word / whole-phrase, case-sensitive match. `.` is included in the
// leading boundary so a qualified member access such as `sqlite3.Cursor` (the
// stdlib database-cursor type, not the product) is not mistaken for the bare
// name; competitor product names appear as standalone words, never as a
// `.Name` member of some other identifier.
export function termRegex(term) {
  const body = escapeRegExp(term).replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![A-Za-z0-9_.])${body}(?![A-Za-z0-9_])`);
}

function walkFiles(root) {
  const out = [];
  const walk = (relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(relDir === "" ? entry.name : `${relDir}/${entry.name}`);
      } else if (entry.isFile()) {
        out.push(relDir === "" ? entry.name : `${relDir}/${entry.name}`);
      }
    }
  };
  walk("");
  return out;
}

function listCandidateFiles(root) {
  const probe = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim() === "true") {
    const listed = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" });
    if (listed.status === 0) {
      return listed.stdout
        .split("\u0000")
        .filter((entry) => entry !== "")
        .slice()
        .sort((a, b) => a.localeCompare(b));
    }
  }
  return walkFiles(root);
}

function scanText(rel, text, compiled) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const { term, regex } of compiled) {
      const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
      let match;
      while ((match = re.exec(line)) !== null) {
        hits.push({
          file: rel,
          line: i + 1,
          column: match.index + 1,
          term,
          shipped: !isNonShipped(rel),
        });
        if (match[0].length === 0) re.lastIndex += 1;
      }
    }
  }
  return hits;
}

export function scanProject({ root = REPO_ROOT, denylistPath = null } = {}) {
  const resolvedRoot = path.resolve(root);
  const effectiveDenylist =
    denylistPath === null ? path.join(resolvedRoot, "scripts", "release", "names.denylist.txt") : denylistPath;
  let terms;
  try {
    terms = loadDenylist(effectiveDenylist);
  } catch (err) {
    return {
      error: `cannot read denylist ${effectiveDenylist}: ${err instanceof Error ? err.message : String(err)}`,
      denylistPath: effectiveDenylist,
      terms: [],
      hits: [],
      filesScanned: 0,
      failed: true,
    };
  }
  const denylistAbs = path.resolve(effectiveDenylist);
  const compiled = terms.map((term) => ({ term, regex: termRegex(term) }));
  const candidates = listCandidateFiles(resolvedRoot);
  const hits = [];
  let filesScanned = 0;
  for (const rel of candidates) {
    const abs = path.resolve(resolvedRoot, rel);
    if (abs === denylistAbs) continue;
    let buffer;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) continue;
      buffer = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue; // binary
    filesScanned += 1;
    hits.push(...scanText(rel, buffer.toString("utf8"), compiled));
  }
  hits.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.term.localeCompare(b.term),
  );
  return {
    error: null,
    denylistPath: effectiveDenylist,
    terms: terms.length,
    hits,
    filesScanned,
    failed: false,
  };
}

const USAGE = `Usage: node scripts/release/check-competitor-names.mjs [options]
  --root <dir>          project root (default: repository root)
  --denylist <file>     denylist text file (default: scripts/release/names.denylist.txt)
  --json                emit machine-readable JSON to stdout
  --include-internal    also fail on hits in non-shipped paths
  --help                show this help
Exit 1 when a denylist term appears in a shipped path (or in any path with
--include-internal); 0 when clean. Missing/unreadable denylist also exits 1.`;

function parseArgs(argv) {
  const args = { root: REPO_ROOT, denylistPath: null, json: false, includeInternal: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--include-internal") args.includeInternal = true;
    else if (arg === "--root" || arg === "--denylist") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--root") args.root = path.resolve(value);
      else args.denylistPath = path.resolve(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const result = scanProject({ root: args.root, denylistPath: args.denylistPath });
  if (result.error) {
    console.error(`error: ${result.error}`);
    return 1;
  }
  const failing = result.hits.filter((hit) => hit.shipped || args.includeInternal);
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          denylistEntries: result.terms,
          filesScanned: result.filesScanned,
          hits: result.hits,
          failing: failing.length,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    for (const hit of result.hits) {
      const scope = hit.shipped ? "shipped" : "non-shipped";
      console.log(`${hit.file}:${hit.line}: ${hit.term} [${scope}]`);
    }
  }
  if (failing.length > 0) {
    for (const hit of failing) {
      console.error(`FAIL ${hit.file}:${hit.line}: denylisted term "${hit.term}" in ${args.includeInternal || hit.shipped ? "shipped path" : "path"}`);
    }
    console.error(
      `check-competitor-names FAILED: ${failing.length} hit(s) in shipped paths (${result.hits.length} total, ${result.terms} terms, ${result.filesScanned} files scanned)`,
    );
    return 1;
  }
  console.error(
    `check-competitor-names ok: ${result.hits.length} non-shipped hit(s), 0 shipped hits (${result.terms} terms, ${result.filesScanned} files scanned)`,
  );
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
