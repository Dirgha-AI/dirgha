#!/usr/bin/env node
/**
 * check-doc-paths.mjs — verify backticked file paths in public docs still exist.
 *
 * Markdown links get checked by docs-truth.mjs; bare `src/foo/bar.ts` mentions
 * inside prose do not. Files get renamed or deleted and the sentence around
 * them keeps pointing at nothing, which makes a doc actively misleading.
 *
 * Scope is deliberately bounded — the public-facing doc sets only:
 *
 *   docs/architecture/*.md  docs/experience/*.md
 *   docs/product/*.md       docs/operations/*.md
 *
 * A path is a single-backtick span that contains "/", has no whitespace, and
 * ends in a known source/doc extension (see EXTENSIONS). These are skipped,
 * not guessed at:
 *
 *   - URLs and protocol targets (`https://…`, `//cdn…`, `mailto:…`);
 *   - absolute paths (`/metrics`, `/api/v1/observability/slo`);
 *   - home-directory paths (`~/.dirgha/keys.json`) — runtime state, no repo file;
 *   - globs, templates, placeholders (`*.md`, `{a,b}`, `src/<mod>/x.ts`,
 *     `$DIR/x.json`, `foo?.ts`);
 *   - spans with spaces (prose, code expressions, CLI invocations);
 *   - anything inside fenced code blocks, and ``double`` spans (literals).
 *
 * Resolution is layered, in this order, and the layer that matched is recorded:
 *
 *   root   the path exists relative to the repository root (the convention);
 *   doc    it exists relative to the containing doc, e.g. `../architecture/x.md`;
 *   base   the section declares a base directory in its heading, e.g.
 *          `### 1.1 Desktop (`desktop/src/`)`, and the path exists under it;
 *   suffix the file exists somewhere in the tree but the doc omits its prefix
 *          (reported as "vague", informational — not a failure).
 *
 * Existence is case-exact, so a wrong-case path fails on Windows too instead
 * of only in Linux CI. `suffix` needs the git index (`git ls-files`, one
 * cheap call, no directory walk); outside a checkout that layer is skipped and
 * the run is strict, so a path that only exists under some other prefix is
 * reported missing rather than silently passing.
 *
 * Three kinds of dead-looking reference are reported separately as "exempt"
 * because they are not claims that a tracked file exists today:
 *
 *   - build output and dependencies (`dist/cli/main.js`, `node_modules/…`),
 *     absent from a fresh checkout by design;
 *   - planned/future work on the same line ("Write `docs/x/NEW.md`", TODO);
 *   - historical records ("moved `docs/lab/SECURITY-REVIEW.md` to the private
 *     workspace", removed/renamed/deleted).
 *
 * Everything exempted still appears in the --json report with its reason, so
 * nothing is silently dropped.
 *
 * Usage:
 *   node scripts/check-doc-paths.mjs [--root <dir>] [--json] [--warn-only]
 *                                    [--show-vague]
 *
 *   --root <dir>   repository root to check (default: parent of this script)
 *   --json         machine-readable report on stdout
 *   --warn-only    report missing paths but exit 0 (advisory / audit mode)
 *   --show-vague   also list suffix-resolved (imprecise) paths in text output
 *   --help, -h     this text
 *
 * Exit codes: 0 all referenced paths exist (or --warn-only), 1 at least one
 * path is missing, 2 usage/internal error. Node stdlib only. Apache-2.0.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");

/** Bounded doc sets this lane owns; add deliberately, not by walking docs/. */
export const DOC_DIRS = [
  "docs/architecture",
  "docs/experience",
  "docs/product",
  "docs/operations",
];

/** Extensions that make a slash-containing token look like a repo path. */
export const EXTENSIONS = [
  ".md",
  ".json",
  ".jsonc",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".yml",
  ".yaml",
  ".css",
  ".toml",
  ".txt",
  ".sh",
];

const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;
const INLINE_CODE = /(`+)([^`\n]+?)\1/g;
const HEADING = /^#{1,6}\s+(.*)$/;
/** A heading that names the directory the section's paths are relative to. */
const HEADING_BASE = /`([^`\s]+\/)`/;
/** A body line that states the same thing in prose. */
const PROSE_BASE = /\b(?:relative to|under|below)\s+`([^`\s]+\/)`/i;
const PLANNED = /\b(write|add|create|introduce|planned|plan to|todo|not yet|will be)\b/i;
const HISTORICAL = /\b(moved|removed|deleted|renamed|retired|no longer|absent)\b/i;
/** Build output and dependencies: legitimately absent from a fresh checkout. */
const BUILD_DIRS = new Set([
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "node_modules",
  ".venv",
  "__pycache__",
]);

/**
 * Blank out fenced code blocks while keeping line numbering intact, so a line
 * number reported here matches the file a human opens.
 */
export function maskCodeFences(text) {
  let fence = null;
  return text
    .split("\n")
    .map((line) => {
      const match = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        if (match && match[1][0] === fence[0] && match[1].length >= fence.length) fence = null;
        return "";
      }
      if (match) {
        fence = match[1];
        return "";
      }
      return line;
    })
    .join("\n");
}

function isUrlOrAbsolute(token) {
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(token) ||
    /^(mailto|tel|data|urn):/i.test(token) ||
    token.startsWith("//") ||
    token.startsWith("/") ||
    token.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(token)
  );
}

function hasPlaceholder(token) {
  return /[*?<>{}$|\\]/.test(token);
}

/**
 * Is this backticked token a checkable repo path?
 * @returns {boolean}
 */
export function isCandidatePath(token) {
  if (token.length === 0 || token.length > 240) return false;
  if (!token.includes("/")) return false;
  if (/\s/.test(token)) return false;
  if (isUrlOrAbsolute(token)) return false;
  if (hasPlaceholder(token)) return false;
  const lower = token.toLowerCase();
  return EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Strip `#anchor` and `:line` suffixes, then trailing prose punctuation. */
function cleanToken(raw) {
  return raw
    .trim()
    .replace(/:[0-9]+(-[0-9]+)?$/, "")
    .replace(/#.*$/, "")
    .replace(TRAILING_PUNCTUATION, "");
}

function exemptReason(lineText, token) {
  const segments = token.split("/");
  if (segments.slice(0, -1).some((segment) => BUILD_DIRS.has(segment))) return "build-output";
  if (HISTORICAL.test(lineText)) return "historical";
  if (PLANNED.test(lineText)) return "planned";
  return null;
}

/**
 * Extract candidate paths from one markdown document, tracking the base
 * directory each section declares in its heading.
 * @returns {Array<{ token: string, line: number, base: string, exempt: string|null }>}
 */
export function extractPathTokens(text) {
  const found = [];
  let base = "";
  maskCodeFences(text)
    .split("\n")
    .forEach((line, index) => {
      const lineNumber = index + 1;
      const heading = HEADING.exec(line);
      if (heading) {
        const declared = HEADING_BASE.exec(heading[1]);
        base = declared ? declared[1].replace(/^\.\//, "").replace(/\/+$/, "") : "";
      } else {
        const prose = PROSE_BASE.exec(line);
        if (prose) base = prose[1].replace(/^\.\//, "").replace(/\/+$/, "");
      }
      for (const match of line.matchAll(INLINE_CODE)) {
        if (match[1].length !== 1) continue; // ``literal`` spans are not paths
        const token = cleanToken(match[2]);
        if (!isCandidatePath(token)) continue;
        found.push({ token, line: lineNumber, base, exempt: exemptReason(line, token) });
      }
    });
  return found;
}

function existsCaseExact(root, absolutePath) {
  const relative = path.relative(root, absolutePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (segment === "") continue;
    let entries;
    try {
      entries = fs.readdirSync(current);
    } catch {
      return false;
    }
    if (!entries.includes(segment)) return false;
    current = path.join(current, segment);
  }
  return true;
}

function listDocs(root) {
  const files = [];
  for (const dir of DOC_DIRS) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      files.push(path.posix.join(dir, entry.name));
    }
  }
  return files.sort();
}

/** Tracked paths grouped by basename, for prefix-agnostic (suffix) lookups. */
function readGitIndex(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    });
    const byBasename = new Map();
    for (const file of out.split("\0")) {
      if (!file) continue;
      const base = file.slice(file.lastIndexOf("/") + 1);
      const list = byBasename.get(base);
      if (list) list.push(file);
      else byBasename.set(base, [file]);
    }
    return byBasename;
  } catch {
    return null;
  }
}

/**
 * Scan the bounded doc sets.
 * @returns {{ files: string[], checked: number, missing: Array, exempt: Array,
 *             vague: Array, byLayer: object }}
 */
export function checkDocPaths({ root = DEFAULT_ROOT } = {}) {
  const files = listDocs(root);
  const index = readGitIndex(root);
  const missing = [];
  const exempt = [];
  const vague = [];
  const byLayer = { root: 0, doc: 0, base: 0, suffix: 0 };
  let checked = 0;

  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    const seen = new Set();
    for (const { token, line, base, exempt: reason } of extractPathTokens(text)) {
      if (seen.has(token)) continue;
      seen.add(token);
      checked += 1;
      const entry = { file, line, token };

      if (existsCaseExact(root, path.resolve(root, token))) {
        byLayer.root += 1;
        continue;
      }
      if (existsCaseExact(root, path.resolve(root, path.dirname(file), token))) {
        byLayer.doc += 1;
        continue;
      }
      if (base && existsCaseExact(root, path.resolve(root, base, token))) {
        byLayer.base += 1;
        continue;
      }
      if (reason) {
        exempt.push({ ...entry, reason });
        continue;
      }
      if (index === null) {
        // No git index: prefix-agnostic matching is unavailable, so be strict
        // rather than silently passing a path that may not exist anywhere.
        missing.push(entry);
        continue;
      }
      const tail = `/${token}`;
      const candidates = (index.get(token.slice(token.lastIndexOf("/") + 1)) ?? []).filter(
        (tracked) => tracked.endsWith(tail),
      );
      if (candidates.length > 0) {
        byLayer.suffix += 1;
        vague.push({ ...entry, candidates: candidates.slice(0, 3), ambiguous: candidates.length });
        continue;
      }
      missing.push(entry);
    }
  }

  return { files, checked, missing, exempt, vague, byLayer, gitIndex: index !== null };
}

function formatEntry(entry) {
  return `${entry.file}:${entry.line}: \`${entry.token}\``;
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let json = false;
  let warnOnly = false;
  let showVague = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[++i];
      if (!value) {
        process.stderr.write("check-doc-paths: --root needs a directory\n");
        return 2;
      }
      root = path.resolve(value);
    } else if (arg === "--json") json = true;
    else if (arg === "--warn-only") warnOnly = true;
    else if (arg === "--show-vague") showVague = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: node scripts/check-doc-paths.mjs [--root <dir>] [--json] [--warn-only] [--show-vague]\n" +
          "checks backticked repo-relative paths in docs/{architecture,experience,product,operations}/*.md\n",
      );
      return 0;
    } else {
      process.stderr.write(`check-doc-paths: unknown argument: ${arg}\n`);
      return 2;
    }
  }

  if (!fs.existsSync(root)) {
    process.stderr.write(`check-doc-paths: root does not exist: ${root}\n`);
    return 2;
  }

  let result;
  try {
    result = checkDocPaths({ root });
  } catch (error) {
    process.stderr.write(`check-doc-paths: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const report = {
    root: path.relative(process.cwd(), root) || ".",
    filesScanned: result.files.length,
    pathsChecked: result.checked,
    resolved: result.byLayer,
    gitIndex: result.gitIndex,
    ok: result.missing.length === 0,
    missing: result.missing,
    vague: result.vague,
    exempt: result.exempt,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const entry of result.missing) process.stdout.write(`missing  ${formatEntry(entry)}\n`);
    if (showVague) {
      for (const entry of result.vague) {
        process.stdout.write(`vague    ${formatEntry(entry)} -> ${entry.candidates[0]}\n`);
      }
    }
    if (!result.gitIndex) {
      process.stdout.write("note: not a git checkout, suffix resolution disabled (strict mode)\n");
    }
    process.stdout.write(
      `check-doc-paths: ${result.files.length} file(s) scanned, ${result.checked} path(s) checked, ` +
        `${result.missing.length} missing, ${result.vague.length} imprecise, ` +
        `${result.exempt.length} exempt (build-output/planned/historical)\n`,
    );
  }

  if (result.missing.length === 0) return 0;
  return warnOnly ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
