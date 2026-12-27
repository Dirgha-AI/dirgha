#!/usr/bin/env node
/**
 * check-store-claims.mjs — fail on Postgres or HA claims until a driver exists.
 *
 * The control plane's only store is SQLite through `node:sqlite` (ADR 0001:
 * one active writer, no failover, no Postgres driver). Prose, Helm values and
 * comments drift back toward "Postgres" and "HA replicas" faster than code
 * grows a driver, so this gate reads the claim surfaces and fails on any
 * Postgres or high-availability claim while no Postgres driver exists.
 *
 * What counts as a driver (both are required before the gate relaxes):
 *   - a Postgres driver dependency in package.json or
 *     packages/control-plane/package.json (`pg`, `postgres`, `pg-pool`,
 *     `pg-promise`, `slonik`, `@neondatabase/serverless`, `@vercel/postgres`);
 *   - an adapter module matching `postgres` under
 *     `packages/control-plane/src/db/` or `src/db/`.
 *
 * Claim surfaces scanned:
 *   - README.md, SECURITY.md, SUPPORT.md, AGENTS.md
 *   - docs/**\/*.md (except the generated docs/EVIDENCE-INDEX.md)
 *   - deploy/**\/*.{md,yaml,yml,txt,tpl}
 *   - packages/**\/README.md and packages/**\/docs/**\/*.md
 *   - skills/**\/*.md
 *   - source files under src/ and packages/ (tests excluded): any line
 *
 * A line that mentions Postgres/PostgreSQL or an HA term (high availability,
 * HA, failover in a store/deployment context, leader election, multi-replica,
 * active-active, standby, zero-downtime, read replica, multi-writer,
 * multi-region, multi-node, horizontal scale, scale-out, replicaCount/replicas
 * > 1, PITR) is a claim unless the line carries a non-claim marker: a
 * negation ("no", "not", "without", "unsupported", "out of scope"), a gap or
 * roadmap marker ("planned", "roadmap", "future", "proposed", "requires",
 * "needs", "before", "until", "not implemented"), or a rejection ("rejects",
 * "fails", "corruption path", "wrong", "trap"). Lines the heuristic cannot
 * classify are listed in `docs/store-claims-allowlist.json` with a reason and
 * optional expiry; stale or expired entries fail too.
 *
 * A proposed design note is skipped only when the file carries
 * `<!-- store-claim: proposed-design -->` AND says "Proposed" AND says
 * "not implemented" — a marker cannot hide a shipped claim.
 *
 * When a driver exists the gate prints the evidence and exits 0; HA claims
 * still need the acceptance evidence in docs/design/store-ha-design.md.
 *
 * Usage:
 *   node scripts/check-store-claims.mjs [--root <dir>] [--allowlist <path>]
 *                                       [--today YYYY-MM-DD] [--json]
 *                                       [--verbose] [--help]
 *
 * Exit codes: 0 no unsupported claim, 1 at least one finding, 2 usage error.
 * Node standard library only. Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
export const DEFAULT_ALLOWLIST = "docs/store-claims-allowlist.json";

const ROOT_DOCS = ["README.md", "SECURITY.md", "SUPPORT.md", "AGENTS.md"];
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".venv",
  "__pycache__",
  "design-parity-v1",
  "bench",
  "datasets",
  "fixtures",
  "benchmark",
  "offline-corpus",
  "test",
  "tests",
  "__tests__",
]);
const SOURCE_EXTENSIONS = new Set([".ts", ".mjs", ".js", ".cjs", ".py"]);
const DEPLOY_EXTENSIONS = new Set([".md", ".yaml", ".yml", ".txt", ".tpl"]);
const GENERATED_SKIP = new Set(["docs/EVIDENCE-INDEX.md"]);

export const DRIVER_PACKAGES = [
  "pg",
  "postgres",
  "pg-pool",
  "pg-promise",
  "slonik",
  "@neondatabase/serverless",
  "@vercel/postgres",
];

export const PROPOSED_DESIGN_MARKER = "<!-- store-claim: proposed-design -->";

const POSTGRES = /\bpostgres(?:ql)?\b/i;

const HA_PATTERNS = [
  { name: "high-availability", regex: /\bhigh[- ]availability\b/i },
  { name: "HA", regex: /\bHA\b/ },
  { name: "leader-election", regex: /\bleader election\b/i },
  { name: "multi-replica", regex: /\bmulti-replica\b/i },
  { name: "multiple-replicas", regex: /\bmultiple replicas\b/i },
  { name: "active-active", regex: /\bactive-active\b/i },
  { name: "standby", regex: /\bstandby\b/i },
  { name: "zero-downtime", regex: /\bzero[- ]downtime\b/i },
  { name: "read-replica", regex: /\bread replicas?\b/i },
  { name: "multi-writer", regex: /\bmulti-writer\b/i },
  { name: "multi-region", regex: /\bmulti-region\b/i },
  { name: "multi-node", regex: /\bmulti-node\b/i },
  { name: "horizontal-scale", regex: /\bhorizontal scal/i },
  { name: "scale-out", regex: /\bscale[- ]out\b/i },
  { name: "replica-count", regex: /\breplicaCount\s*[:=]\s*(?:[2-9]|\d{2,})\b/ },
  { name: "replicas", regex: /\breplicas\s*[:=]\s*(?:[2-9]|\d{2,})\b/ },
  { name: "pitr", regex: /\bPITR\b/ },
  {
    name: "failover",
    regex: /\bfailover\b/i,
    context: /\b(database|db|store|sqlite|postgres(?:ql)?|replica|leader|multi-node|multi-region|availability|cluster|ha)\b/i,
  },
];

const NON_CLAIM_PATTERNS = [
  /\bno\b/i,
  /\bnot\b/i,
  /\bnon-ha\b/i,
  /\bnever\b/i,
  /\bwithout\b/i,
  /\bnone\b/i,
  /\bcannot\b/i,
  /\bcan't\b/i,
  /\bdoes not\b/i,
  /\bdoesn't\b/i,
  /\bdo not\b/i,
  /\bdon't\b/i,
  /\bisn't\b/i,
  /\baren't\b/i,
  /\bwon't\b/i,
  /\bunsupported\b/i,
  /\bout of\b[^.\n]{0,40}\bscope\b/i,
  /\bnot implemented\b/i,
  /\bnot built\b/i,
  /\bnot claimed\b/i,
  /\bnot offered\b/i,
  /\bnot available\b/i,
  /\bnot yet\b/i,
  /\bnot met\b/i,
  /\bnot exist\b/i,
  /\babsent\b/i,
  /\bmissing\b/i,
  /\bplanned\b/i,
  /\broadmap\b/i,
  /\bfuture\b/i,
  /\bproposed\b/i,
  /\bdesign note\b/i,
  /\brequires?\b/i,
  /\brequired\b/i,
  /\bneeds?\b/i,
  /\bbefore\b/i,
  /\buntil\b/i,
  /\bwould\b/i,
  /\brather than\b/i,
  /\bgaps?\b/i,
  /\bwrong\b/i,
  /\btrap\b/i,
  /\bcorruption\b/i,
  /\brejects?\b/i,
  /\brejected\b/i,
  /\bfails?\b/i,
  /\bfailed\b/i,
  /\bexplicitly\b/i,
  /\bdeferred\b/i,
  /\bdeferral\b/i,
  /\bexcluded\b/i,
  /\bexempt\b/i,
  /\bwhen\b[^.\n]{0,40}\blands?\b/i,
  /\bplaceholder\b/i,
];

function walk(root, relativeDir, accept, out) {
  const absolute = path.join(root, relativeDir);
  let entries;
  try {
    entries = fs.readdirSync(absolute, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.posix.join(relativeDir.split(path.sep).join(path.posix.sep), entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, relative, accept, out);
    } else if (entry.isFile()) {
      if (accept(relative, entry.name)) out.push(relative);
    }
  }
  return out;
}

function isTestFile(name) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

/** Files the store-claim pass covers, repo-root relative and sorted. */
export function listClaimFiles(root = DEFAULT_ROOT) {
  const files = [];
  for (const name of ROOT_DOCS) {
    if (fs.existsSync(path.join(root, name))) files.push(name);
  }
  walk(root, "docs", (rel, name) => name.endsWith(".md") && !GENERATED_SKIP.has(rel), files);
  walk(root, "deploy", (rel, name) => DEPLOY_EXTENSIONS.has(path.extname(name)), files);
  walk(root, "skills", (rel, name) => name.endsWith(".md"), files);
  walk(
    root,
    "packages",
    (rel, name) =>
      name === "README.md" ||
      (rel.includes("/docs/") && name.endsWith(".md")) ||
      (rel.includes("/src/") && SOURCE_EXTENSIONS.has(path.extname(name)) && !isTestFile(name)),
    files,
  );
  walk(
    root,
    "src",
    (rel, name) => SOURCE_EXTENSIONS.has(path.extname(name)) && !isTestFile(name),
    files,
  );
  return [...new Set(files)].sort();
}

/** Detect a real Postgres driver: a driver dependency AND an adapter module. */
export function detectPostgresDriver(root = DEFAULT_ROOT) {
  const dependencies = [];
  for (const manifest of ["package.json", "packages/control-plane/package.json"]) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8"));
    } catch {
      continue;
    }
    const deps = {
      ...(parsed.dependencies ?? {}),
      ...(parsed.devDependencies ?? {}),
      ...(parsed.optionalDependencies ?? {}),
    };
    for (const name of DRIVER_PACKAGES) {
      if (deps[name]) dependencies.push(`${manifest}: ${name}`);
    }
  }
  const modules = [];
  for (const dir of ["packages/control-plane/src/db", "src/db"]) {
    const absolute = path.join(root, dir);
    let entries;
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && /postgres/i.test(entry.name) && !isTestFile(entry.name)) {
        modules.push(`${dir}/${entry.name}`);
      }
    }
  }
  return { present: dependencies.length > 0 && modules.length > 0, dependencies, modules };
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

function nonClaimMarker(line) {
  for (const pattern of NON_CLAIM_PATTERNS) {
    const match = pattern.exec(line);
    if (match) return match[0];
  }
  return null;
}

/** True when the file is a proposed design note that says so honestly. */
export function isProposedDesign(text) {
  return (
    text.includes(PROPOSED_DESIGN_MARKER) &&
    /Status:\s*\**\s*Proposed/i.test(text) &&
    /not implemented/i.test(text)
  );
}

/**
 * Check one file's text. Returns { findings, allowed, proposedDesign }.
 * `findings` entries: { file, line, kind, match, message }.
 */
export function checkText({ file, text }) {
  const findings = [];
  const allowed = [];
  if (isProposedDesign(text)) {
    return { findings, allowed, proposedDesign: true };
  }
  if (text.includes(PROPOSED_DESIGN_MARKER)) {
    findings.push({
      file,
      line: 1,
      kind: "proposed-design-unmarked",
      match: PROPOSED_DESIGN_MARKER,
      message: "proposed-design marker requires both a Proposed status and the words 'not implemented'",
    });
  }
  const lines = text.split("\n");
  const allowContinuation = !SOURCE_EXTENSIONS.has(path.extname(file));
  let previousMarker = null;
  let previousEndsSentence = true;
  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();
    if (trimmed === "") {
      previousMarker = null;
      previousEndsSentence = true;
      return;
    }
    const lineNumber = index + 1;
    const hits = [];
    const postgres = POSTGRES.exec(line);
    if (postgres) hits.push({ kind: "postgres-claim", match: postgres[0] });
    for (const pattern of HA_PATTERNS) {
      if (pattern.context && !pattern.context.test(line)) continue;
      const match = pattern.regex.exec(line);
      if (match) hits.push({ kind: "ha-claim", match: match[0], pattern: pattern.name });
    }
    const isMarkdown = file.endsWith(".md");
    const isHeading = isMarkdown && /^#{1,6}\s/.test(trimmed);
    const isQuestion = trimmed.endsWith("?");
    const isBlockStart =
      (isMarkdown && /^#{1,6}\s/.test(trimmed)) || /^([-*+]\s|\d+[.)]\s|\||>|```)/.test(trimmed);
    let baseMarker = nonClaimMarker(line);
    if (!baseMarker && isHeading) baseMarker = "heading";
    if (!baseMarker && isQuestion) baseMarker = "question";
    let marker = baseMarker;
    if (!marker && allowContinuation && previousMarker && !previousEndsSentence && !isBlockStart) {
      marker = `continuation of non-claim line (${previousMarker})`;
      baseMarker = previousMarker;
    }
    if (hits.length > 0) {
      for (const hit of hits) {
        const entry = { file, line: lineNumber, kind: hit.kind, match: hit.match, lineText: trimmed };
        if (marker) {
          allowed.push({ ...entry, marker });
        } else {
          findings.push({
            ...entry,
            message:
              hit.kind === "postgres-claim"
                ? "Postgres claim while no Postgres driver exists (SQLite single-writer today)"
                : `HA claim (${hit.pattern}) while no Postgres driver or failover proof exists`,
          });
        }
      }
    }
    const endsSentence = /[.!?;]\s*$/.test(trimmed);
    if (baseMarker) {
      previousMarker = baseMarker;
      previousEndsSentence = endsSentence;
    } else if (hits.length > 0) {
      previousMarker = null;
      previousEndsSentence = endsSentence;
    } else if (allowContinuation && previousMarker && !previousEndsSentence && !isBlockStart) {
      previousEndsSentence = endsSentence;
    } else {
      previousMarker = null;
      previousEndsSentence = endsSentence;
    }
  });
  return { findings, allowed, proposedDesign: false };
}

function allowlistFinding(finding, entries, used, today) {
  for (const entry of entries) {
    if (entry.file !== "*" && entry.file !== finding.file) continue;
    if (!finding.lineText.includes(entry.contains)) continue;
    if (entry.expires && entry.expires < today) {
      used.add(entry);
      return { allowed: false, expired: entry };
    }
    used.add(entry);
    return { allowed: true };
  }
  return { allowed: false };
}

/** Run the store-claim pass. */
export function checkStoreClaims({
  root = DEFAULT_ROOT,
  allowlistPath = undefined,
  today = new Date().toISOString().slice(0, 10),
} = {}) {
  const driver = detectPostgresDriver(root);
  const files = listClaimFiles(root);
  if (driver.present) {
    return { driver, files, findings: [], allowed: [], proposedDesign: [], allowlist: null, skipped: true };
  }
  const allow = loadAllowlist(allowlistPath ?? path.join(root, DEFAULT_ALLOWLIST), {
    required: allowlistPath !== undefined,
  });
  const used = new Set();
  const findings = [];
  const allowed = [];
  const proposedDesign = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const result = checkText({ file, text });
    if (result.proposedDesign) proposedDesign.push(file);
    for (const finding of result.findings) {
      const verdict = allowlistFinding(finding, allow.entries, used, today);
      if (verdict.allowed) {
        allowed.push({ ...finding, allowlisted: true });
        continue;
      }
      if (verdict.expired) finding.message += ` (allowlist entry expired ${verdict.expired.expires})`;
      findings.push(finding);
    }
    allowed.push(...result.allowed);
  }
  for (const entry of allow.entries) {
    if (used.has(entry)) continue;
    findings.push({
      file: entry.file,
      line: 0,
      kind: "allowlist-stale",
      match: entry.contains,
      message: `allowlist entry matches nothing: "${entry.contains}"`,
    });
  }
  return { driver, files, findings, allowed, proposedDesign, allowlist: allow.path, skipped: false };
}

function formatFinding(finding) {
  const where = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
  return `${where}: ${finding.kind}: "${finding.match}" — ${finding.message}`;
}

const USAGE = `usage: node scripts/check-store-claims.mjs [--root <dir>] [--allowlist <path>] [--today YYYY-MM-DD] [--json] [--verbose] [--help]

  --root <dir>       repository root (default: repo containing this script)
  --allowlist <path> allowlist JSON (default: docs/store-claims-allowlist.json)
  --today YYYY-MM-DD date for allowlist expiry checks
  --json             machine-readable report on stdout
  --verbose          also print non-claim and allowlisted lines
  --help             this text

Exit: 0 no unsupported claim (or a Postgres driver exists), 1 findings, 2 usage error.
`;

function main(argv) {
  let root = DEFAULT_ROOT;
  let allowlistPath;
  let today;
  let json = false;
  let verbose = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--allowlist") allowlistPath = path.resolve(argv[++i]);
    else if (arg === "--today") today = argv[++i];
    else if (arg === "--json") json = true;
    else if (arg === "--verbose") verbose = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      return 0;
    } else {
      process.stderr.write(`check-store-claims: unknown argument: ${arg}\n`);
      return 2;
    }
  }
  let result;
  try {
    result = checkStoreClaims({ root, allowlistPath, today });
  } catch (error) {
    process.stderr.write(`check-store-claims: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.skipped) {
    process.stdout.write(
      `check-store-claims: Postgres driver detected (${[...result.driver.dependencies, ...result.driver.modules].join(", ")}); ` +
        `claim gate inactive — HA claims still need the evidence in docs/design/store-ha-design.md\n`,
    );
  } else {
    for (const finding of result.findings) process.stdout.write(`${formatFinding(finding)}\n`);
    if (verbose) {
      for (const hit of result.allowed) {
        const why = hit.allowlisted ? "allowlisted" : `non-claim: ${hit.marker}`;
        process.stdout.write(`(allowed, ${why}) ${hit.file}:${hit.line}: "${hit.match}"\n`);
      }
    }
    process.stdout.write(
      `check-store-claims: ${result.files.length} files scanned, ${result.findings.length} claim(s), ` +
        `${result.allowed.length} non-claim mention(s), ${result.proposedDesign.length} proposed design note(s) ` +
        `(Postgres driver: absent)\n`,
    );
  }
  return result.findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
