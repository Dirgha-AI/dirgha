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
 * What counts as a driver (all three are required before the gate flips):
 *   - a Postgres driver dependency in package.json or
 *     packages/control-plane/package.json (`pg`, `postgres`, `pg-pool`,
 *     `pg-promise`, `slonik`, `@neondatabase/serverless`, `@vercel/postgres`);
 *   - an adapter module matching `postgres` under
 *     `packages/control-plane/src/db/` or `src/db/` whose contents import one
 *     of those driver packages (a filename or an empty stub is not a driver);
 *   - the adapter imported by the store wiring (`repository.ts`, `config.ts`,
 *     `server.ts` or `app.ts` under packages/control-plane/src).
 *
 * Before the driver exists, any Postgres/PostgreSQL or HA mention fails unless
 * the sentence carries a non-claim marker:
 *   - a negation bound to the claim ("no Postgres driver", "not HA",
 *     "without a Postgres driver", "no HA, failover, or multi-region recovery");
 *   - a predicate negation after the claim ("is not implemented", "not
 *     supported", "not a working HA deployment", "remains unsupported");
 *   - a gap/rejection/roadmap marker ("planned", "roadmap", "future",
 *     "proposed", "requires", "needs", "before", "until", "rejects", "gaps",
 *     "wrong", "trap", "corruption", "out of scope", "when ... lands").
 * Markers are evaluated per sentence, and requirement markers only count when
 * they precede the claim. Lines the heuristic cannot classify are listed in
 * `docs/store-claims-allowlist.json` with a reason and optional expiry; stale
 * or expired entries fail too. Wildcard (`file: "*"`) entries are rejected.
 *
 * After the driver exists the gate does not switch off: Postgres claims pass,
 * but an HA claim still fails unless the line carries an evidence marker
 * `<!-- ha-evidence: path/to/evidence -->` naming an existing file (the
 * failover/chaos evidence from docs/design/store-ha-design.md).
 *
 * Claim surfaces scanned:
 *   - root *.md (README, SECURITY, SUPPORT, AGENTS, CONTRIBUTING, ...,
 *     CHANGELOG.md — historical lines are allowlisted, not rewritten)
 *   - docs/**\/*.md (except the generated docs/EVIDENCE-INDEX.md)
 *   - deploy/**\/*.{md,yaml,yml,txt,tpl}
 *   - .github/workflows/*.yml
 *   - packages/**\/README.md and packages/**\/docs/**\/*.md
 *   - skills/**\/*.md
 *   - source files under src/ and packages/ (tests excluded): any line
 *
 * A proposed design note under `docs/design/` is skipped only when the file
 * carries `<!-- store-claim: proposed-design -->` AND says "Proposed" AND
 * says "not implemented". The guard trusts a docs/design note that says so;
 * the driver check and PR review remain the backstop for shipped code.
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

const DRIVER_IMPORT = new RegExp(
  `(?:from\\s+["'](?:${DRIVER_PACKAGES.map((name) => name.replace("/", "\\/")).join("|")})["']` +
    `|require\\(\\s*["'](?:${DRIVER_PACKAGES.map((name) => name.replace("/", "\\/")).join("|")})["']\\s*\\)` +
    `|import\\(\\s*["'](?:${DRIVER_PACKAGES.map((name) => name.replace("/", "\\/")).join("|")})["']\\s*\\))`,
);

const WIRING_FILES = [
  "packages/control-plane/src/db/repository.ts",
  "packages/control-plane/src/config.ts",
  "packages/control-plane/src/server.ts",
  "packages/control-plane/src/app.ts",
];

export const PROPOSED_DESIGN_MARKER = "<!-- store-claim: proposed-design -->";
export const HA_EVIDENCE_MARKER = /<!--\s*ha-evidence:\s*([^\s>]+)\s*-->/g;

const POSTGRES = /\bpostgres(?:ql)?\b/gi;

const HA_PATTERNS = [
  { name: "high-availability", regex: /\bhigh[- ]availability\b/gi },
  { name: "HA", regex: /\bHA\b/g },
  { name: "leader-election", regex: /\bleader election\b/gi },
  { name: "multi-replica", regex: /\bmulti-replica\b/gi },
  { name: "multiple-replicas", regex: /\bmultiple replicas\b/gi },
  { name: "active-active", regex: /\bactive-active\b/gi },
  { name: "standby", regex: /\bstandby\b/gi },
  { name: "zero-downtime", regex: /\bzero[- ]downtime\b/gi },
  { name: "read-replica", regex: /\bread replicas?\b/gi },
  { name: "multi-writer", regex: /\bmulti-writer\b/gi },
  { name: "multi-region", regex: /\bmulti-region\b/gi },
  { name: "multi-node", regex: /\bmulti-node\b/gi },
  { name: "horizontal-scale", regex: /\bhorizontal scal\w*/gi },
  { name: "scale-out", regex: /\bscale[- ]out\b/gi },
  { name: "replica-count", regex: /\breplicaCount\s*[:=]\s*(?:[2-9]|\d{2,})\b/g },
  { name: "replicas", regex: /\breplicas\s*[:=]\s*(?:[2-9]|\d{2,})\b/g },
  { name: "pitr", regex: /\bPITR\b/g },
  {
    name: "failover",
    regex: /\bfailover\b/gi,
    context: /\b(database|db|store|sqlite|postgres(?:ql)?|replica|leader|multi-node|multi-region|availability|cluster|ha|automatic)\b/i,
  },
];

/** Negation words that bind to a claim when they sit just before it. */
const NEGATION_BEFORE =
  /\b(no|not|non-ha|never|without|none|cannot|can't|does not|doesn't|do not|don't|isn't|aren't|won't)\s+(?:\w[\w-]*[/-]?\s*){0,3}$/i;

/** Predicate negations that follow a claim: "is not implemented", "not supported". */
const NEGATION_AFTER =
  /\b(?:(?:is|are|was|were|remains?|stays?|becomes?|be|been|being|does|do|did|has|have|had)\s+)?(?:not|never|no longer)\b\s+(?:implemented|built|claimed|offered|available|yet|met|supported|a\b|an\b|the\b|working|possible|part of|in scope|required|needed|present|shipped|enabled|used|allowed|provide|provides|offer|offers|include|includes|support|supports|exist|have|has|be|been|run|runs|ship|ships|mean|means|give|gives|apply|applies|count|counts|replace|replaces|introduce|introduces|authorize|authorizes|change|changes|affect|affects|imply|implies|hide|hides|depend|depends|require|requires|need|needs|do|does|did|the same|what|how|why|where|who)\b/i;

const STRONG_MARKERS =
  /\b(unsupported|non-ha|not implemented|not built|not been built|not claimed|not offered|not available|not yet|not met|not exist|absent|missing|deferred|deferral|excluded|exempt|placeholder|wrong|trap|corruption|gaps?|rather than|rejected|removed?|removes?|no longer|fail(?:s|ed|ure)?)\b/i;

const OUT_OF_SCOPE = /\bout of\b[^.;]{0,40}\bscope\b/i;
const REJECTION_BEFORE = /\b(rejects?|rejected|fails?|failed|blocks?|blocked|forbids?|forbidden)\b.{0,80}$/i;
const ROADMAP = /\b(planned|roadmap|future|proposed|design note)\b/i;
const WHEN_LANDS = /\bwhen\b[^.;]{0,40}\blands?\b/i;
const REQUIREMENT_BEFORE = /\b(requires?|required|needs?|before|until)\b/i;
const REQUIRES_AFTER = /\brequires?\b/i;
const NEEDS_AFTER = /\bneeds?\b/i;
const LIST_VERB = /\b(is|are|was|were|has|have|had|supports?|provides?|offers?|includes?|runs?|uses?|ships?|gives?|means?|remains?|requires?|needs?|required)\b/i;
const LINE_NON_CLAIM =
  /\b(no|not|non-ha|never|without|none|cannot|can't|does not|doesn't|do not|don't|isn't|aren't|won't|unsupported|planned|roadmap|future|proposed|design note|requires?|required|needs?|before|until|rejects?|rejected|fails?|failed|failure|wrong|trap|corruption|gaps?|rather than|not implemented|not built|not claimed|not offered|not available|not yet|not met|not exist|absent|missing|deferred|deferral|excluded|exempt|placeholder|removed?|removes?|no longer)\b/i;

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
  let rootEntries = [];
  try {
    rootEntries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    rootEntries = [];
  }
  for (const entry of rootEntries) {
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(entry.name);
  }
  walk(root, "docs", (rel, name) => name.endsWith(".md") && !GENERATED_SKIP.has(rel), files);
  walk(root, "deploy", (rel, name) => DEPLOY_EXTENSIONS.has(path.extname(name)), files);
  walk(root, ".github/workflows", (rel, name) => name.endsWith(".yml") || name.endsWith(".yaml"), files);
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

/** Detect a real Postgres driver: dependency + importing adapter + store wiring. */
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
  const scanDbDir = (dir) => {
    const absolute = path.join(root, dir);
    let entries;
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        scanDbDir(relative);
        continue;
      }
      if (!entry.isFile() || !/postgres/i.test(entry.name) || isTestFile(entry.name)) continue;
      const content = fs.readFileSync(path.join(root, relative), "utf8");
      if (DRIVER_IMPORT.test(content)) modules.push(relative);
    }
  };
  scanDbDir("packages/control-plane/src/db");
  scanDbDir("src/db");
  const wiring = [];
  for (const file of WIRING_FILES) {
    let content;
    try {
      content = fs.readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    if (/(?:from\s+["'][^"']*postgres[^"']*["']|require\(\s*["'][^"']*postgres[^"']*["']\s*\))/i.test(content)) {
      wiring.push(file);
    }
  }
  return {
    present: dependencies.length > 0 && modules.length > 0 && wiring.length > 0,
    dependencies,
    modules,
    wiring,
  };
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
    if (entry.file === "*") {
      throw new Error(`${allowlistPath}: entry ${index} uses file "*"; allowlist entries must name one file`);
    }
    if (entry.contains.trim().length < 10) {
      throw new Error(`${allowlistPath}: entry ${index} "contains" is too short (need at least 10 characters)`);
    }
    if (entry.expires !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires)) {
      throw new Error(`${allowlistPath}: entry ${index} has invalid "expires" (want YYYY-MM-DD)`);
    }
  });
  return { entries, path: allowlistPath };
}

/** True when the file is a proposed design note under docs/design/ that says so. */
export function isProposedDesign(text, file = "") {
  return (
    file.startsWith("docs/design/") &&
    file.endsWith(".md") &&
    text.includes(PROPOSED_DESIGN_MARKER) &&
    /Status:\s*\*\*\s*Proposed|Status:\s*Proposed/i.test(text) &&
    /not implemented/i.test(text)
  );
}

function sentencesWithOffsets(line) {
  const out = [];
  let start = 0;
  const boundary = /[.!?;]\s+/g;
  let match;
  while ((match = boundary.exec(line)) !== null) {
    const end = match.index + 1;
    out.push({ text: line.slice(start, end), offset: start });
    start = match.index + match[0].length;
  }
  if (start < line.length) out.push({ text: line.slice(start), offset: start });
  return out;
}

function findHits(sentence) {
  const hits = [];
  for (const match of sentence.matchAll(POSTGRES)) {
    hits.push({ kind: "postgres-claim", match: match[0], index: match.index, pattern: "postgres" });
  }
  for (const pattern of HA_PATTERNS) {
    if (pattern.context && !pattern.context.test(sentence)) continue;
    for (const match of sentence.matchAll(pattern.regex)) {
      if (pattern.name === "HA" && /non-$/i.test(sentence.slice(Math.max(0, match.index - 4), match.index))) {
        continue;
      }
      hits.push({ kind: "ha-claim", match: match[0], index: match.index, pattern: pattern.name });
    }
  }
  return hits;
}

function noListMarker(before) {
  const matches = [...before.matchAll(/\bno\b/gi)];
  if (matches.length === 0) return false;
  const last = matches[matches.length - 1];
  const segment = before.slice(last.index + 2);
  if (!/^[\s\w/-]*(?:,[\s\w/-]*)*(?:,?\s*(?:or|and|nor)\s+[\s\w/-]*)?$/i.test(segment)) return false;
  return !LIST_VERB.test(segment);
}

/** Return the non-claim marker bound to one hit, or null when it is a claim. */
export function markerForHit(sentence, hit) {
  const before = sentence.slice(0, hit.index);
  const after = sentence.slice(hit.index + hit.match.length);
  if (NEGATION_BEFORE.test(before)) return "negation-before";
  if (noListMarker(before)) return "no-list";
  if (NEGATION_AFTER.test(after)) return "negation-after";
  if (REQUIRES_AFTER.test(after) || NEEDS_AFTER.test(after)) return "requires-after";
  if (STRONG_MARKERS.test(sentence)) return "strong-marker";
  if (OUT_OF_SCOPE.test(sentence)) return "out-of-scope";
  if (REJECTION_BEFORE.test(before)) return "rejection-before";
  if (ROADMAP.test(sentence)) return "roadmap";
  if (WHEN_LANDS.test(sentence)) return "when-lands";
  if (REQUIREMENT_BEFORE.test(before)) return "requirement-before";
  return null;
}

/**
 * Check one file's text. Returns { findings, allowed, proposedDesign }.
 * `findings` entries: { file, line, kind, match, pattern, lineText, message }.
 */
export function checkText({ file, text }) {
  const findings = [];
  const allowed = [];
  if (isProposedDesign(text, file)) {
    return { findings, allowed, proposedDesign: true };
  }
  if (text.includes(PROPOSED_DESIGN_MARKER)) {
    findings.push({
      file,
      line: 1,
      kind: "proposed-design-unmarked",
      match: PROPOSED_DESIGN_MARKER,
      message:
        "proposed-design marker requires a docs/design/*.md file with a Proposed status and the words 'not implemented'",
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
    const isMarkdown = file.endsWith(".md");
    const isHeading = isMarkdown && /^#{1,6}\s/.test(trimmed);
    const isQuestion = trimmed.endsWith("?");
    const isBlockStart =
      (isMarkdown && /^#{1,6}\s/.test(trimmed)) || /^([-*+]\s|\d+[.)]\s|\||>|```)/.test(trimmed);
    let baseMarker = null;
    if (isHeading) baseMarker = "heading";
    else if (isQuestion) baseMarker = "question";
    let lineMarker = baseMarker;
    if (!lineMarker && allowContinuation && previousMarker && !previousEndsSentence && !isBlockStart) {
      lineMarker = `continuation of non-claim line (${previousMarker})`;
      baseMarker = previousMarker;
    }
    let lineHasHit = false;
    let lineMarkerForContinuation = baseMarker;
    for (const sentence of sentencesWithOffsets(line)) {
      const hits = findHits(sentence.text);
      if (hits.length === 0) continue;
      lineHasHit = true;
      for (const hit of hits) {
        const entry = {
          file,
          line: lineNumber,
          kind: hit.kind,
          match: hit.match,
          pattern: hit.pattern,
          lineText: trimmed,
        };
        const marker = lineMarker ?? markerForHit(sentence.text, hit);
        if (marker) {
          allowed.push({ ...entry, marker });
          if (!lineMarkerForContinuation) lineMarkerForContinuation = marker;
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
    if (!lineHasHit && !lineMarkerForContinuation && LINE_NON_CLAIM.test(trimmed)) {
      lineMarkerForContinuation = "non-claim line";
    }
    if (lineMarkerForContinuation) {
      previousMarker = lineMarkerForContinuation;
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
    if (entry.file !== finding.file) continue;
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

function existsCaseExact(root, relativePath) {
  const absolute = path.resolve(root, relativePath);
  if (!fs.existsSync(absolute)) return false;
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..")) return false;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (segment === "") continue;
    if (!fs.readdirSync(current).includes(segment)) return false;
    current = path.join(current, segment);
  }
  return true;
}

function haEvidencePaths(lineText) {
  return [...lineText.matchAll(HA_EVIDENCE_MARKER)].map((match) => match[1]);
}

/** Run the store-claim pass. */
export function checkStoreClaims({
  root = DEFAULT_ROOT,
  allowlistPath = undefined,
  today = new Date().toISOString().slice(0, 10),
} = {}) {
  const driver = detectPostgresDriver(root);
  const files = listClaimFiles(root);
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
      if (driver.present) {
        if (finding.kind === "postgres-claim") {
          allowed.push({ ...finding, marker: "postgres driver present" });
          continue;
        }
        if (finding.kind === "ha-claim") {
          const evidence = haEvidencePaths(finding.lineText);
          const existing = evidence.find((candidate) => existsCaseExact(root, candidate));
          if (existing) {
            allowed.push({ ...finding, marker: `ha-evidence: ${existing}` });
            continue;
          }
          finding.message = evidence.length
            ? `HA claim cites a missing ha-evidence path: ${evidence.join(", ")}`
            : "HA claim without an evidence marker (<!-- ha-evidence: path -->) — cite the failover/chaos evidence";
        }
      }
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
  return {
    driver,
    mode: driver.present ? "post-driver" : "pre-driver",
    files,
    findings,
    allowed,
    proposedDesign,
    allowlist: allow.path,
  };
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

Exit: 0 no unsupported claim, 1 findings, 2 usage error.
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
  } else {
    for (const finding of result.findings) process.stdout.write(`${formatFinding(finding)}\n`);
    if (verbose) {
      for (const hit of result.allowed) {
        const why = hit.allowlisted ? "allowlisted" : `non-claim: ${hit.marker}`;
        process.stdout.write(`(allowed, ${why}) ${hit.file}:${hit.line}: "${hit.match}"\n`);
      }
    }
    const driverNote = result.driver.present
      ? `Postgres driver detected (${[...result.driver.dependencies, ...result.driver.modules, ...result.driver.wiring].join(", ")}); HA claims require <!-- ha-evidence: path -->`
      : "Postgres driver: absent";
    process.stdout.write(
      `check-store-claims: ${result.files.length} files scanned, ${result.findings.length} claim(s), ` +
        `${result.allowed.length} non-claim mention(s), ${result.proposedDesign.length} proposed design note(s) ` +
        `(${driverNote})\n`,
    );
  }
  return result.findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
