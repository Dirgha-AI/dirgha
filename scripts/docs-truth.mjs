#!/usr/bin/env node
/**
 * docs-truth.mjs — check documentation claims against the repository (UN11).
 *
 * Prose drifts: a version number survives a release, a moved file leaves a
 * dead link, a "supported" line outlives the feature. This scanner reads
 * README.md, CHANGELOG.md and docs/**\/*.md and checks the claims it can
 * verify mechanically:
 *
 *   - local markdown links resolve to an existing path (relative to the doc);
 *   - `Dirgha <version>` mentions equal package.json's version;
 *   - `Latest tag vX.Y.Z` mentions name an existing git tag;
 *   - the first released heading in CHANGELOG.md equals package.json's version;
 *   - explicit claim markers:
 *       <!-- claim: version=2.2.3 -->   version must equal package.json
 *       <!-- claim: tag=v2.2.3 -->      tag must exist
 *       <!-- claim: file=docs/x.md -->  path must exist (repo-root relative)
 *   - qualitative claims ("supported", "production-ready", "generally
 *     available") need an evidence marker on the same or one of the two
 *     preceding lines:
 *       <!-- evidence: src/feature/__tests__/feature.test.ts -->
 *     or an entry in the claim allowlist (scope statements, quoted upstream
 *     text, historical records, intentional forward-looking text).
 *
 * The allowlist is JSON: { "entries": [ { "file": "docs/x.md",
 * "contains": "distinctive excerpt", "reason": "...", "expires": "YYYY-MM-DD" } ] }.
 * `file` may be "*". The allowlist only suppresses qualitative-claim
 * findings: a version, tag, link, file or evidence finding always fails,
 * even when the same line carries an allowlisted phrase. Entries that no
 * longer match anything, or that have expired, are reported too: an
 * allowlist that silently rots is the same problem as a stale claim.
 *
 * Code fences are ignored. CHANGELOG.md and docs/release/** are historical
 * records: they are only checked for links and markers (plus the CHANGELOG
 * head version), because older entries are history and must not be rewritten.
 *
 * Usage:
 *   node scripts/docs-truth.mjs [--root <dir>] [--allowlist <path>] [--json]
 *                               [--today YYYY-MM-DD] [--no-git]
 *
 * Exit codes: 0 every claim is supported, 1 at least one claim failed,
 * 2 usage error. Apache-2.0.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
const DOC_ROOTS = ["README.md", "CHANGELOG.md"];
const DOC_DIR = "docs";
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv"]);
/** Generated summary; scanning it would only restate other files. */
const GENERATED_SKIP = new Set(["docs/EVIDENCE-INDEX.md"]);
const QUALITATIVE = /\b(production-ready|production ready|generally available|supported)\b/gi;
const VERSION_MENTION = /\bDirgha\s+v?(\d+\.\d+\.\d+)\b/gi;
const TAG_MENTION = /\bLatest tag\s+(v\d+\.\d+\.\d+)\b/gi;
const MARKER = /<!--\s*(claim|evidence):\s*([^>]*?)\s*-->/g;

function walkMarkdown(root, relativeDir, out) {
  const absolute = path.join(root, relativeDir);
  let entries;
  try {
    entries = fs.readdirSync(absolute, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkMarkdown(root, path.join(relativeDir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(path.posix.join(relativeDir.split(path.sep).join(path.posix.sep), entry.name));
    }
  }
  return out;
}

/** Markdown files the truth pass covers, root-relative and sorted. */
export function listDocFiles(root = DEFAULT_ROOT) {
  const files = [];
  for (const name of DOC_ROOTS) {
    if (fs.existsSync(path.join(root, name))) files.push(name);
  }
  walkMarkdown(root, DOC_DIR, files);
  return files.filter((file) => !GENERATED_SKIP.has(file)).sort();
}

/**
 * Blank out fenced code blocks while keeping line numbering intact. Links and
 * words inside an example code block are illustrations, not claims.
 */
export function maskCodeFences(text) {
  const lines = text.split("\n");
  let fence = null;
  return lines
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

function isExternal(target) {
  return (
    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
    target.startsWith("#") ||
    target.startsWith("//") ||
    target === ""
  );
}

function resolveLink(root, docFile, target) {
  const clean = target.split("#")[0].split("?")[0];
  if (clean === "") return null;
  let decoded = clean;
  try {
    decoded = decodeURI(clean);
  } catch {
    // keep the raw target; existence check will report it if it is wrong
  }
  return path.resolve(root, path.dirname(docFile), decoded);
}

function existsCaseExact(root, absolutePath) {
  if (!fs.existsSync(absolutePath)) return false;
  // existsSync is case-insensitive on some hosts; check each segment so a
  // wrong-case link fails on every platform, not just Linux.
  const relative = path.relative(root, absolutePath);
  if (relative.startsWith("..")) return true;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (segment === "") continue;
    if (!fs.readdirSync(current).includes(segment)) return false;
    current = path.join(current, segment);
  }
  return true;
}

/** Parse `<!-- claim: ... -->` / `<!-- evidence: ... -->` markers with lines. */
export function parseMarkers(text) {
  const markers = [];
  for (const match of text.matchAll(MARKER)) {
    const line = text.slice(0, match.index).split("\n").length;
    const payload = match[2].trim();
    if (match[1] === "claim") {
      for (const token of payload.split(/\s+/)) {
        const eq = token.indexOf("=");
        if (eq > 0) markers.push({ kind: "claim", type: token.slice(0, eq), value: token.slice(eq + 1), line });
      }
    } else {
      for (const value of payload.split(/[\s,]+/)) {
        if (value) markers.push({ kind: "evidence", value, line });
      }
    }
  }
  return markers;
}

function readTags(root) {
  try {
    return new Set(
      execFileSync("git", ["tag", "--list"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n")
        .map((tag) => tag.trim())
        .filter(Boolean),
    );
  } catch {
    return null;
  }
}

function changelogHeadVersion(text) {
  for (const line of text.split("\n")) {
    const match = /^##\s+\[([^\]]+)\]/.exec(line);
    if (!match) continue;
    if (match[1].toLowerCase() === "unreleased") continue;
    return match[1];
  }
  return null;
}

/**
 * Check one document. Returns findings:
 * { file, line, kind, message }. `evidence` markers are also validated for
 * existence here so a qualitative claim cannot point at a missing file.
 */
export function checkDocument({ root, file, text, version, tags = null }) {
  const findings = [];
  const masked = maskCodeFences(text);
  const lines = masked.split("\n");
  const markers = parseMarkers(masked);
  const evidenceLines = new Set(markers.filter((m) => m.kind === "evidence").map((m) => m.line));
  const isChangelog = path.posix.basename(file) === "CHANGELOG.md";
  const isHistorical = isChangelog || file.startsWith("docs/release/");

  const push = (line, kind, message) => findings.push({ file, line, kind, message });

  for (const marker of markers) {
    if (marker.kind === "evidence") {
      if (!existsCaseExact(root, path.resolve(root, marker.value))) {
        push(marker.line, "evidence-missing", `evidence path does not exist: ${marker.value}`);
      }
      continue;
    }
    if (marker.type === "version") {
      if (marker.value !== version) {
        push(marker.line, "version", `claim marker says ${marker.value}, package.json says ${version}`);
      }
    } else if (marker.type === "tag") {
      if (tags === null) {
        push(marker.line, "tag-unverified", `cannot verify tag ${marker.value}: not a git checkout`);
      } else if (!tags.has(marker.value)) {
        push(marker.line, "tag", `tag does not exist: ${marker.value}`);
      }
    } else if (marker.type === "file") {
      if (!existsCaseExact(root, path.resolve(root, marker.value))) {
        push(marker.line, "file-missing", `claimed file does not exist: ${marker.value}`);
      }
    } else {
      push(marker.line, "marker-unknown", `unknown claim marker: ${marker.type}`);
    }
  }

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1];
      if (isExternal(target)) continue;
      const resolved = resolveLink(root, file, target);
      if (resolved === null) continue;
      if (!existsCaseExact(root, resolved)) {
        push(lineNumber, "link", `link target does not exist: ${target}`);
      }
    }

    if (!isHistorical) {
      for (const match of line.matchAll(VERSION_MENTION)) {
        if (match[1] !== version) {
          push(lineNumber, "version", `mentions Dirgha ${match[1]}, package.json says ${version}`);
        }
      }
      for (const match of line.matchAll(TAG_MENTION)) {
        if (tags === null) {
          push(lineNumber, "tag-unverified", `cannot verify tag ${match[1]}: not a git checkout`);
        } else if (!tags.has(match[1])) {
          push(lineNumber, "tag", `tag does not exist: ${match[1]}`);
        }
      }
    }

    if (isHistorical) return;
    const qualitative = [...line.matchAll(QUALITATIVE)];
    if (qualitative.length === 0) return;
    const hasEvidence = [0, 1, 2].some((back) => evidenceLines.has(lineNumber - back));
    if (hasEvidence) return;
    push(lineNumber, "qualitative", `"${qualitative[0][0]}" claim without an evidence marker`);
  });

  if (isChangelog) {
    const head = changelogHeadVersion(masked);
    if (head !== null && head !== version) {
      push(1, "version", `CHANGELOG.md head release is ${head}, package.json says ${version}`);
    }
  }

  return findings;
}

function loadAllowlist(allowlistPath, { required = false } = {}) {
  if (!allowlistPath || !fs.existsSync(allowlistPath)) {
    if (required) throw new Error(`allowlist not found: ${allowlistPath}`);
    return { entries: [], path: null };
  }
  const parsed = JSON.parse(fs.readFileSync(allowlistPath, "utf8"));
  const entries = Array.isArray(parsed) ? parsed : parsed.entries;
  if (!Array.isArray(entries)) throw new Error(`${allowlistPath}: expected an array or { "entries": [...] }`);
  entries.forEach((entry, index) => {
    if (!entry || typeof entry.file !== "string" || typeof entry.contains !== "string") {
      throw new Error(`${allowlistPath}: entry ${index} needs string "file" and "contains"`);
    }
    if (entry.expires !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires)) {
      throw new Error(`${allowlistPath}: entry ${index} has invalid "expires" (want YYYY-MM-DD)`);
    }
  });
  return { entries, path: allowlistPath };
}

function allowlistFinding(finding, lineText, entries, used, today) {
  for (const entry of entries) {
    if (entry.file !== "*" && entry.file !== finding.file) continue;
    if (!lineText.includes(entry.contains)) continue;
    if (entry.expires && entry.expires < today) {
      used.add(entry);
      return { allowed: false, expired: entry };
    }
    used.add(entry);
    return { allowed: true };
  }
  return { allowed: false };
}

/**
 * Run the truth pass.
 * @returns {{ findings: Array, allowed: Array, files: string[], allowlist: object }}
 */
export function checkDocs({
  root = DEFAULT_ROOT,
  allowlistPath = undefined,
  today = new Date().toISOString().slice(0, 10),
  useGit = true,
} = {}) {
  const manifestPath = path.join(root, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const version = String(manifest.version);
  const tags = useGit ? readTags(root) : null;
  const files = listDocFiles(root);
  const allow = loadAllowlist(allowlistPath ?? path.join(root, "docs", "claims-allowlist.json"), {
    required: allowlistPath !== undefined,
  });
  const used = new Set();
  const findings = [];
  const allowed = [];

  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const lines = text.split("\n");
    for (const finding of checkDocument({ root, file, text, version, tags })) {
      const lineText = lines[finding.line - 1] ?? "";
      const verdict =
        finding.kind === "qualitative"
          ? allowlistFinding(finding, lineText, allow.entries, used, today)
          : { allowed: false };
      if (verdict.allowed) {
        allowed.push(finding);
        continue;
      }
      if (verdict.expired) {
        finding.message += ` (allowlist entry expired ${verdict.expired.expires})`;
      }
      findings.push(finding);
    }
  }

  for (const entry of allow.entries) {
    if (used.has(entry)) continue;
    findings.push({
      file: entry.file,
      line: 0,
      kind: "allowlist-stale",
      message: `allowlist entry matches nothing: "${entry.contains}"`,
    });
  }

  return { findings, allowed, files, allowlist: allow.path };
}

function formatFinding(finding) {
  const where = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
  return `${where}: ${finding.kind}: ${finding.message}`;
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let allowlistPath;
  let json = false;
  let today;
  let useGit = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--allowlist") allowlistPath = path.resolve(argv[++i]);
    else if (arg === "--today") today = argv[++i];
    else if (arg === "--json") json = true;
    else if (arg === "--no-git") useGit = false;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node scripts/docs-truth.mjs [--root <dir>] [--allowlist <path>] [--json] [--today YYYY-MM-DD] [--no-git]\n");
      return 0;
    } else {
      process.stderr.write(`docs-truth: unknown argument: ${arg}\n`);
      return 2;
    }
  }

  let result;
  try {
    result = checkDocs({ root, allowlistPath, today, useGit });
  } catch (error) {
    process.stderr.write(`docs-truth: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const finding of result.findings) process.stdout.write(`${formatFinding(finding)}\n`);
    process.stdout.write(
      `docs-truth: ${result.files.length} files, ${result.findings.length} unsupported claim(s), ` +
        `${result.allowed.length} allowlisted\n`,
    );
  }
  return result.findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
