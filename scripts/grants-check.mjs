#!/usr/bin/env node
/**
 * Grants pack checker (UN12).
 *
 * Validates docs/grants/*.md before owner review:
 *  - the four required documents exist and carry their required sections;
 *  - SUBMISSIONS.md has exactly six numbered programs, each with a fit, a
 *    requirements checklist, a draft short answer, at least one owner
 *    placeholder, and `Status: draft - not submitted`;
 *  - every `[OWNER: ...]` placeholder is closed and non-empty (and is listed
 *    in the report);
 *  - every money, percentage or metric number sits on a line with an
 *    `[OWNER:]`, `[src:]` or `[VERIFY]` marker;
 *  - no TODO/TBD/FIXME leftovers;
 *  - DEADLINES.md marks at least one date [VERIFY].
 *
 * Library use:
 *   import { checkPack, loadPack } from "./grants-check.mjs";
 *   const result = checkPack(loadPack("docs/grants"));
 *
 * CLI use:
 *   node scripts/grants-check.mjs [--dir docs/grants] [--json]
 * Exit codes: 0 pass, 1 pack errors, 2 usage error.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const USAGE = `Usage: node scripts/grants-check.mjs [--dir docs/grants] [--json]

Checks the grants/investor pack for placeholders, unsourced numeric claims and
submission status. Exit codes: 0 pass, 1 pack errors, 2 usage error.`;

export const REQUIRED_DOCS = ["ONE-PAGER.md", "EVIDENCE-PACK.md", "SUBMISSIONS.md", "DEADLINES.md"];

/** Headings (any level) that must appear in a document, matched case-insensitively. */
export const REQUIRED_SECTIONS = {
  "ONE-PAGER.md": ["Problem", "Product", "Wedge", "Evidence", "Team", "Ask"],
  "EVIDENCE-PACK.md": ["What we cannot claim yet"],
  "DEADLINES.md": ["Calendar"],
};

export const SUBMISSION_STATUS = "draft - not submitted";
export const SUBMISSION_COUNT = 6;

const MARKER_RE = /\[(?:OWNER:|src:|VERIFY)/;
const PLACEHOLDER_RE = /\[OWNER:([^\]]*)\]/g;
const OPEN_PLACEHOLDER_RE = /\[OWNER:/g;
const UNFINISHED_RE = /\b(?:TODO|TBD|FIXME)\b/;

/**
 * Numeric patterns that read as a claim (money, percentage, metric count).
 * Dates, times, versions, RFC/NIP numbers and list markers are stripped
 * first by stripExempt().
 */
const NUMERIC_CLAIM_PATTERNS = [
  { kind: "currency", re: /(?:[$€₹£]|\b(?:USD|EUR|INR)\b)\s?\d/ },
  { kind: "percent", re: /\b\d+(?:\.\d+)?\s?%/ },
  {
    kind: "metric",
    re: /\b\d[\d,]*\s+(?:tests?|test cases|PRs?|pull requests?|commits?|users?|customers?|downloads?|installs?|stars?|workspaces?|repos?|repositories)\b/i,
  },
];

/** Remove tokens that are not claims: code, link targets, dates, times, versions, id numbers, list markers. */
export function stripExempt(text) {
  return text
    .replace(/`[^`]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}\b/g, " ")
    .replace(/(?<![\d.,$€₹£])\bv?\d+\.\d+(?:\.\d+)?\b/g, " ")
    .replace(/\b(?:NIP|RFC|PR|BUD|NUT|MM|UN|GR)\s?-?\d+\b/g, " ")
    .replace(/§\s?\d+/g, " ")
    .replace(/^\s*\d+[.)]\s/, " ");
}

function headingMatcher(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^#{1,6}\\s+.*${escaped}`, "im");
}

function scanDocument(name, content, errors, placeholders) {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("|")) continue;

    let opened = 0;
    let closed = 0;
    for (const match of line.matchAll(PLACEHOLDER_RE)) {
      closed++;
      const value = match[1].trim();
      if (!value) {
        errors.push({ path: name, line: lineNo, rule: "empty-placeholder", message: "[OWNER:] is empty" });
      } else {
        placeholders.push({ path: name, line: lineNo, text: `[OWNER: ${value}]` });
      }
    }
    for (const _ of line.matchAll(OPEN_PLACEHOLDER_RE)) opened++;
    if (opened > closed) {
      errors.push({ path: name, line: lineNo, rule: "unclosed-placeholder", message: "[OWNER: ...] is not closed with ]" });
    }

    if (UNFINISHED_RE.test(line) && !line.includes("[OWNER:")) {
      errors.push({ path: name, line: lineNo, rule: "unfinished-marker", message: line.trim().slice(0, 120) });
    }

    if (MARKER_RE.test(line)) continue;
    const scrubbed = stripExempt(line);
    for (const { kind, re } of NUMERIC_CLAIM_PATTERNS) {
      const found = re.exec(scrubbed);
      if (found) {
        errors.push({
          path: name,
          line: lineNo,
          rule: "unsupported-number",
          message: `${kind} claim "${found[0]}" needs [src: ...], [VERIFY] or [OWNER: ...] on the same line`,
        });
        break;
      }
    }
  }
}

function submissionSections(content) {
  const sections = [];
  let current = null;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const heading = /^##\s+(\d+)\.\s+(.*)$/.exec(lines[i]);
    if (heading) {
      current = { index: Number(heading[1]), title: heading[2].trim(), line: i + 1, body: [] };
      sections.push(current);
    } else if (current) {
      current.body.push(lines[i]);
    }
  }
  return sections.map((s) => ({ ...s, body: s.body.join("\n") }));
}

/**
 * Check a pack, given as { "ONE-PAGER.md": "<text>", ... } or a Map.
 * Returns { ok, errors, placeholders, documents, programs }.
 */
export function checkPack(files) {
  const docs = new Map(files instanceof Map ? files : Object.entries(files));
  const errors = [];
  const placeholders = [];

  for (const name of REQUIRED_DOCS) {
    if (!docs.has(name)) {
      errors.push({ path: name, line: 0, rule: "missing-document", message: `required document ${name} is missing` });
    }
  }

  for (const [name, content] of docs) {
    if (typeof content !== "string") {
      errors.push({ path: name, line: 0, rule: "invalid-document", message: "document content must be a string" });
      continue;
    }
    scanDocument(name, content, errors, placeholders);
    for (const section of REQUIRED_SECTIONS[name] ?? []) {
      if (!headingMatcher(section).test(content)) {
        errors.push({ path: name, line: 0, rule: "missing-section", message: `missing section "${section}"` });
      }
    }
  }

  let programs = [];
  const submissions = docs.get("SUBMISSIONS.md");
  if (typeof submissions === "string") {
    programs = submissionSections(submissions);
    if (programs.length !== SUBMISSION_COUNT) {
      errors.push({
        path: "SUBMISSIONS.md",
        line: 0,
        rule: "submission-count",
        message: `expected ${SUBMISSION_COUNT} numbered programs, found ${programs.length}`,
      });
    }
    const expected = Array.from({ length: SUBMISSION_COUNT }, (_, i) => i + 1);
    const actual = programs.map((p) => p.index);
    if (actual.join(",") !== expected.join(",")) {
      errors.push({ path: "SUBMISSIONS.md", line: 0, rule: "submission-numbering", message: `expected sections 1..${SUBMISSION_COUNT}, got ${actual.join(",")}` });
    }
    for (const program of programs) {
      const checks = [
        [/\bFit\b/, "missing-fit", "program needs a Fit line"],
        [/\bRequirements\b/, "missing-requirements", "program needs a requirements checklist"],
        [/\bDraft short answer\b/, "missing-draft", "program needs a draft short answer"],
        [/\[OWNER:/, "missing-placeholder", "program needs at least one [OWNER: ...] placeholder"],
      ];
      for (const [re, rule, message] of checks) {
        if (!re.test(program.body)) errors.push({ path: "SUBMISSIONS.md", line: program.line, rule, message });
      }
      const status = /^Status:\s*(.+)$/m.exec(program.body);
      if (!status) {
        errors.push({ path: "SUBMISSIONS.md", line: program.line, rule: "missing-status", message: "program needs a Status line" });
      } else if (status[1].trim() !== SUBMISSION_STATUS) {
        errors.push({
          path: "SUBMISSIONS.md",
          line: program.line,
          rule: "submission-status",
          message: `status must be "${SUBMISSION_STATUS}", got "${status[1].trim()}"`,
        });
      }
    }
    // No submission may silently be marked sent/submitted anywhere.
    for (const line of (submissions.match(/^Status:.*$/gm) ?? [])) {
      if (line.trim() !== `Status: ${SUBMISSION_STATUS}`) {
        errors.push({ path: "SUBMISSIONS.md", line: 0, rule: "submission-status", message: `unexpected status line: ${line.trim()}` });
      }
    }
  }

  const deadlines = docs.get("DEADLINES.md");
  if (typeof deadlines === "string" && !deadlines.includes("[VERIFY")) {
    errors.push({ path: "DEADLINES.md", line: 0, rule: "missing-verify", message: "deadline calendar needs at least one [VERIFY] marker" });
  }

  return {
    ok: errors.length === 0,
    errors,
    placeholders,
    documents: [...docs.keys()].sort(),
    programs: programs.map((p) => ({ index: p.index, title: p.title })),
  };
}

/** Read the required documents from a directory; missing files are left out so checkPack reports them. */
export function loadPack(dir) {
  const files = {};
  for (const name of REQUIRED_DOCS) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) files[name] = fs.readFileSync(full, "utf8");
  }
  return files;
}

function printHuman(dir, result) {
  const lines = [];
  lines.push(`grants pack: ${dir}`);
  lines.push(`documents: ${result.documents.join(", ") || "(none)"}`);
  if (result.programs.length > 0) {
    lines.push(`programs: ${result.programs.length} (all ${SUBMISSION_STATUS})`);
  }
  lines.push(`placeholders: ${result.placeholders.length}`);
  for (const p of result.placeholders) {
    lines.push(`  ${p.path}:${p.line}  ${p.text}`);
  }
  if (result.errors.length > 0) {
    lines.push(`errors: ${result.errors.length}`);
    for (const e of result.errors) {
      const where = e.line > 0 ? `${e.path}:${e.line}` : e.path;
      lines.push(`  ${where} [${e.rule}] ${e.message}`);
    }
  }
  lines.push(result.ok ? "grants-check: PASS" : "grants-check: FAIL");
  console.log(lines.join("\n"));
}

function main(argv) {
  const args = { dir: "docs/grants", json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") {
      args.dir = argv[++i];
      if (!args.dir) {
        console.error("--dir needs a value");
        console.error(USAGE);
        return 2;
      }
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`unknown argument: ${arg}`);
      console.error(USAGE);
      return 2;
    }
  }
  const result = checkPack(loadPack(args.dir));
  if (args.json) {
    console.log(JSON.stringify({ dir: args.dir, ...result }, null, 2));
  } else {
    printHuman(args.dir, result);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
