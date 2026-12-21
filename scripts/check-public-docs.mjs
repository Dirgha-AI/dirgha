#!/usr/bin/env node
/**
 * check-public-docs.mjs — public/private hygiene audit for documentation.
 *
 * Implements the machine-checkable half of `docs/PUBLIC-PRIVATE-POLICY.md`: the
 * repository is public, so the prose in `docs/**\/*.md` plus the root `README.md`
 * and `AGENTS.md` must not leak the private workspace, its commercial strategy,
 * internal status ratios, or competitor product names.
 *
 * Four rule families, each reporting `file:line`:
 *
 *   internal-path   private workspace locations (mission-control, ralph-parity,
 *                   /tmp/opencode, D:\Programs\Capy, D:\Programs\Cache)
 *   pricing         pricing ladders, fundraising and unit economics
 *   status-ratio    internal status ratios that are not backed by a committed
 *                   artifact (16/34, 124/229)
 *   competitor-name conservative product-name list, matched case-sensitive as a
 *                   whole word so `sqlite3.Cursor` (the stdlib type) is not a
 *                   hit; security-scanner tool names (semgrep, gitleaks, trivy)
 *                   are never treated as competitors, and a `Snyk` mention in a
 *                   scanning/SBOM/advisory sentence is reported as allowlisted
 *                   rather than failing the run.
 *
 * Everything is scanned, including fenced code blocks: an example path in a
 * fence is still published text. Two documents are exempt because they exist to
 * enumerate these very patterns (see EXEMPT_FILES).
 *
 * Usage:
 *   node scripts/check-public-docs.mjs [--root <dir>] [--json] [--warn-only]
 *                                     [--verbose] [--help]
 *
 *     --warn-only   report findings but exit 0 (advisory run)
 *     --verbose     also print allowlisted (scanner-context) hits
 *
 * Exit codes: 0 clean (or --warn-only), 1 at least one finding, 2 usage error.
 * Node standard library only. Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
const DOC_DIR = "docs";
const ROOT_DOC_FILES = ["README.md", "AGENTS.md"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv", "__pycache__"]);

/**
 * Documents that exist to name the forbidden patterns. Everything else in
 * `docs/` is audited. Adding an entry here is a deliberate policy decision, so
 * each one carries its reason in the output.
 */
export const EXEMPT_FILES = new Map([
  [
    "docs/PUBLIC-PRIVATE-POLICY.md",
    "policy text: lists the forbidden paths, pricing and ratios as examples",
  ],
  [
    "docs/release/NAME-POLICY.md",
    "name policy: enumerates competitor names to explain the release denylist",
  ],
]);

/** Third-party scanner tooling: named in docs on purpose, never a competitor. */
const ALLOWED_SCANNER_NAMES = new Set(["semgrep", "gitleaks", "trivy"]);

/** A competitor mention inside a scanning sentence is tool discussion, not positioning. */
const SCANNER_CONTEXT = /\b(scan|scanner|scanning|scanned|sbom|advisory|vulnerabilit\w*)\b/i;

const COMPETITOR_NAMES = [
  "Cursor",
  "Windsurf",
  "Devin",
  "Claude Code",
  "Codex",
  "Copilot",
  "Antigravity",
  "Snyk",
];

const INTERNAL_PATH_PATTERNS = [
  /mission-control/i,
  /ralph-parity/i,
  /\/tmp\/opencode/i,
  // Windows and POSIX spellings of the private workspace locations.
  /[A-Za-z]:[\\/]programs[\\/]capy\b/i,
  /[A-Za-z]:[\\/]programs[\\/]cache\b/i,
];

const PRICING_PATTERNS = [
  /\$149(?![\d.,])/,
  /\$25k\b/i,
  /\$75k\b/i,
  /\$150k\b/i,
  /\bunit[-\s]economics\b/i,
  /\bpitch\s+decks?\b/i,
  /\binvestors?\b/i,
];

const STATUS_RATIO_PATTERNS = [/\b16\s*\/\s*34\b/, /\b124\s*\/\s*229\b/];

const RULES = [
  {
    category: "internal-path",
    patterns: INTERNAL_PATH_PATTERNS,
    message: "private workspace path in public documentation",
  },
  {
    category: "pricing",
    patterns: PRICING_PATTERNS,
    message: "pricing/fundraising content belongs in the private workspace",
  },
  {
    category: "status-ratio",
    patterns: STATUS_RATIO_PATTERNS,
    message: "internal status ratio without a committed artifact",
  },
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Case-sensitive whole-word / whole-phrase match with `.` excluded from the
// leading boundary, mirroring scripts/release/check-competitor-names.mjs:
// `sqlite3.Cursor` is the stdlib cursor type, not the product.
function competitorRegex(name) {
  const body = escapeRegExp(name).replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![A-Za-z0-9_.])${body}(?![A-Za-z0-9_])`);
}

export const COMPETITOR_RULES = COMPETITOR_NAMES.filter(
  (name) => !ALLOWED_SCANNER_NAMES.has(name.toLowerCase()),
).map((name) => ({ name, regex: competitorRegex(name) }));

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
      walkMarkdown(root, path.posix.join(relativeDir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(path.posix.join(relativeDir, entry.name));
    }
  }
  return out;
}

/** Documents the audit covers, repo-root relative, forward slashes, sorted. */
export function listDocFiles(root = DEFAULT_ROOT) {
  const files = [];
  for (const name of ROOT_DOC_FILES) {
    if (fs.existsSync(path.join(root, name))) files.push(name);
  }
  walkMarkdown(root, DOC_DIR, files);
  return files.filter((file) => !EXEMPT_FILES.has(file));
}

/** Scan one document. Returns { findings, allowlisted } with line numbers. */
export function checkDocument({ file, text }) {
  const findings = [];
  const allowlisted = [];
  const lines = text.split("\n");

  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") return;
    const lineNumber = index + 1;
    const push = (category, matched, message) =>
      findings.push({ file, line: lineNumber, category, match: matched, message, lineText: line.trim() });

    for (const rule of RULES) {
      for (const pattern of rule.patterns) {
        const match = pattern.exec(line);
        if (match) push(rule.category, match[0], rule.message);
      }
    }

    for (const competitor of COMPETITOR_RULES) {
      const match = competitor.regex.exec(line);
      if (!match) continue;
      if (competitor.name === "Snyk" && SCANNER_CONTEXT.test(line)) {
        allowlisted.push({
          file,
          line: lineNumber,
          category: "competitor-name",
          match: match[0],
          message: "security-scanner mention (allowed)",
          lineText: line.trim(),
        });
        continue;
      }
      push("competitor-name", match[0], "competitor product name requires neutral wording");
    }
  });

  return { findings, allowlisted };
}

/** Run the audit over the tree. */
export function checkPublicDocs({ root = DEFAULT_ROOT } = {}) {
  const files = listDocFiles(root);
  const findings = [];
  const allowlisted = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), "utf8");
    } catch (error) {
      throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const result = checkDocument({ file, text });
    findings.push(...result.findings);
    allowlisted.push(...result.allowlisted);
  }
  return {
    root,
    files,
    exempt: [...EXEMPT_FILES].map(([file, reason]) => ({ file, reason })),
    findings,
    allowlisted,
  };
}

function formatFinding(finding) {
  return `${finding.file}:${finding.line}: ${finding.category}: "${finding.match}" — ${finding.message}`;
}

const USAGE = `usage: node scripts/check-public-docs.mjs [--root <dir>] [--json] [--warn-only] [--verbose] [--help]

  --root <dir>   repository root to audit (default: repo containing this script)
  --json         machine-readable report on stdout
  --warn-only    report findings and exit 0
  --verbose      also print allowlisted (security-scanner) mentions
  --help         this text

Rules: internal-path, pricing, status-ratio, competitor-name.
Exit: 0 clean (or --warn-only), 1 findings, 2 usage error.
`;

function main(argv) {
  let root = DEFAULT_ROOT;
  let json = false;
  let warnOnly = false;
  let verbose = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[++i];
      if (!value) {
        process.stderr.write("check-public-docs: --root needs a directory\n");
        return 2;
      }
      root = path.resolve(value);
    } else if (arg === "--json") json = true;
    else if (arg === "--warn-only") warnOnly = true;
    else if (arg === "--verbose") verbose = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      return 0;
    } else {
      process.stderr.write(`check-public-docs: unknown argument: ${arg}\n`);
      return 2;
    }
  }

  let result;
  try {
    result = checkPublicDocs({ root });
  } catch (error) {
    process.stderr.write(`check-public-docs: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const report = {
    ok: result.findings.length === 0,
    root: result.root,
    files: result.files,
    fileCount: result.files.length,
    exempt: result.exempt,
    findings: result.findings,
    allowlisted: result.allowlisted,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const finding of result.findings) process.stdout.write(`${formatFinding(finding)}\n`);
    if (verbose) {
      for (const hit of result.allowlisted) {
        process.stdout.write(`(allowed) ${formatFinding(hit)}\n`);
      }
    }
    process.stdout.write(
      `check-public-docs: ${report.fileCount} files, ${report.findings.length} finding(s), ` +
        `${report.allowlisted.length} allowlisted, ${result.exempt.length} exempt\n`,
    );
  }

  if (warnOnly) return 0;
  return result.findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
