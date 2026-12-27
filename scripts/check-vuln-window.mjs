#!/usr/bin/env node
/**
 * check-vuln-window.mjs — keep one vulnerability-response window everywhere.
 *
 * The repository states one response window for security reports:
 *
 *   acknowledgement within 48 hours and a remediation status update within 14 days
 *
 * This gate fails when a required policy document stops carrying that exact
 * sentence, or when any scanned document states a different response window
 * (for example 24 hours / 72 hours, or a business-days qualifier) in a
 * vulnerability-response sentence. Unrelated 24-hour windows (backup
 * intervals, cache TTLs) are ignored.
 *
 * Usage:
 *   node scripts/check-vuln-window.mjs [--root <dir>] [--json] [--help]
 *
 * Exit codes: 0 clean, 1 finding, 2 usage error. Node standard library only.
 * Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { maskCodeFences } from "./docs-truth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");

export const CANONICAL =
  "acknowledgement within 48 hours and a remediation status update within 14 days";

export const REQUIRED_DOCS = Object.freeze([
  "SECURITY.md",
  "SUPPORT.md",
  "docs/security/DISCLOSURE.md",
  "docs/security/QUESTIONNAIRE.md",
  "docs/security/SECURITY-QUESTIONNAIRE.md",
]);

const ROOT_DOCS = ["SECURITY.md", "SUPPORT.md", "README.md"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".venv"]);

const VULN_CONTEXT = /\b(vulnerab\w*|security report\w*|security disclosure|coordinated disclosure|remediation status|response target\w*)\b/i;
const RESPONSE_VERB = /\b(acknowledg\w*|triage\w*|respond\w*|response|status update|remediat\w*|patches?|patched|patching|fix|fixes|fixed|fixing)\b/i;
const REGULATORY_CONTEXT = /\b(early[_ ]warning|notification_72h|actively exploited|CRA|Regulation \(EU\) 2024\/2847|report pack|reporting stage|advisory|advisories)\b/i;
const WINDOW = /\b(\d+)[\s-]*(business days?|working days?|hours?|days?|h|d)\b/gi;
const ALLOWED = new Set(["48 hours", "14 days"]);

function normalize(text) {
  return text.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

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

export function listScannedDocs(root = DEFAULT_ROOT) {
  const files = [];
  for (const name of ROOT_DOCS) {
    if (fs.existsSync(path.join(root, name))) files.push(name);
  }
  walkMarkdown(root, "docs", files);
  return files.sort();
}

/** Check one document's text. Returns findings without file context. */
export function checkText(text) {
  const findings = [];
  const masked = maskCodeFences(text);
  const lines = masked.split("\n");
  let paragraph = [];

  const flush = () => {
    if (paragraph.length === 0) return;
    let joined = "";
    const offsets = [];
    for (const entry of paragraph) {
      offsets.push({ start: joined.length, line: entry.line });
      joined += (joined ? " " : "") + entry.text.trim();
    }
    const lineFor = (index) => {
      let line = offsets[0]?.line ?? 1;
      for (const offset of offsets) if (offset.start <= index) line = offset.line;
      return line;
    };
    const sentencePattern = /[^.!?]+[.!?]*/g;
    let match;
    while ((match = sentencePattern.exec(joined)) !== null) {
      const sentence = match[0].trim();
      if (!sentence) continue;
      if (!VULN_CONTEXT.test(sentence) || !RESPONSE_VERB.test(sentence)) continue;
      if (REGULATORY_CONTEXT.test(sentence)) continue;
      WINDOW.lastIndex = 0;
      let windowMatch;
      while ((windowMatch = WINDOW.exec(sentence)) !== null) {
        const unit = windowMatch[2].toLowerCase();
        const phrase =
          unit.startsWith("business") || unit.startsWith("working")
            ? `${windowMatch[1]} ${unit}`
            : unit.startsWith("hour") || unit === "h"
              ? `${windowMatch[1]} hours`
              : `${windowMatch[1]} days`;
        if (ALLOWED.has(phrase)) continue;
        findings.push({
          line: lineFor(match.index),
          rule: "conflicting-window",
          message: `vulnerability-response sentence states "${phrase}" instead of the canonical 48 hours / 14 days`,
          excerpt: sentence.slice(0, 160),
        });
      }
    }
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      flush();
      continue;
    }
    paragraph.push({ line: index + 1, text: line });
  }
  flush();
  return findings;
}

/** Run the gate over a repository root. */
export function checkVulnWindow(root = DEFAULT_ROOT) {
  const findings = [];
  for (const doc of REQUIRED_DOCS) {
    const absolute = path.join(root, doc);
    if (!fs.existsSync(absolute)) {
      findings.push({ file: doc, line: 0, rule: "missing-doc", message: "required policy document is missing" });
      continue;
    }
    const text = fs.readFileSync(absolute, "utf8");
    if (!normalize(text).includes(CANONICAL)) {
      findings.push({
        file: doc,
        line: 0,
        rule: "missing-canonical",
        message: `required document does not contain the canonical sentence: "${CANONICAL}"`,
      });
    }
  }
  const scanned = listScannedDocs(root);
  for (const doc of scanned) {
    const text = fs.readFileSync(path.join(root, doc), "utf8");
    for (const finding of checkText(text)) findings.push({ file: doc, ...finding });
  }
  return { canonical: CANONICAL, required: [...REQUIRED_DOCS], scanned: scanned.length, findings };
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--root requires a value");
      options.root = path.resolve(value);
      index += 1;
    } else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

const USAGE = `Usage:
  node scripts/check-vuln-window.mjs [--root <dir>] [--json] [--help]

Fails when a required policy document stops carrying the canonical
vulnerability-response sentence, or when a scanned document states a
conflicting response window. Exit 0 clean, 1 finding, 2 usage error.`;

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`check-vuln-window: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const result = checkVulnWindow(options.root);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.findings.length === 0) {
    process.stdout.write(
      `check-vuln-window: ok (${result.scanned} docs scanned, ${result.required.length} required docs carry the canonical sentence)\n`,
    );
  } else {
    for (const finding of result.findings) {
      process.stdout.write(`${finding.file}:${finding.line} [${finding.rule}] ${finding.message}\n`);
    }
    process.stdout.write(`check-vuln-window: ${result.findings.length} finding(s)\n`);
  }
  return result.findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
