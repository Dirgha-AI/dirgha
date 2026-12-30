#!/usr/bin/env node
/**
 * docs-freeze-gate.mjs — docs truth and freeze gate for Dirgha-AI repositories.
 *
 * Marketing copy and volatile metrics drift apart: a benchmark figure lands in
 * a README, a retracted number survives a rewrite, a competitor name slips into
 * a profile page, an em dash returns, or the category line gets reworded. This
 * gate fails closed on those edits before they merge.
 *
 * Rules (configured in config/docs-freeze.json):
 *
 *   banned-word      marketing vocabulary and banned phrases on narrative surfaces
 *   em-dash          U+2014 on narrative surfaces (U+2013 is reported as info)
 *   category-line    the verbatim category line appears, and at most once standalone
 *   one-liner        the verbatim one-liner appears, and at most once standalone
 *   one-product      "Dirgha Suite", "four products", "four capabilities", "suite of products"
 *   retracted-figure retracted percentages, retired latency figures, comparator 100 TPR
 *   competitor-name  competitor product names (case-sensitive proper nouns)
 *   inline-metric    hardcoded benchmark figures / volatile metrics outside allowed paths
 *
 * Plus a diff-aware PR blocker: `--diff-base <ref>` scans added lines in the git
 * diff for inline metrics, retracted figures and competitor names outside the
 * allowed metric paths.
 *
 * Zero dependencies (Node 22+ builtins only). Exit codes: 0 clean, 1 findings,
 * 2 usage or config error. Apache-2.0.
 *
 * Usage:
 *   node scripts/docs-freeze-gate.mjs --repo <dir> --name <repo>
 *        [--config <path>] [--json] [--summary] [--today YYYY-MM-DD]
 *        [--diff-base <ref>]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = path.resolve(HERE, "..", "config", "docs-freeze.json");
export const RULES = [
  "banned-word",
  "em-dash",
  "category-line",
  "one-liner",
  "one-product",
  "retracted-figure",
  "competitor-name",
  "inline-metric",
];

export function loadConfig(file = DEFAULT_CONFIG) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function validateConfig(config) {
  const errors = [];
  if (!config || typeof config !== "object") return ["config is not an object"];
  if (config.schema !== "dirgha.docs-freeze.v1") errors.push(`unexpected schema "${config.schema}"`);
  if (typeof config.categoryLine !== "string" || !config.categoryLine) errors.push("categoryLine is required");
  if (typeof config.oneLiner !== "string" || !config.oneLiner) errors.push("oneLiner is required");
  for (const key of ["bannedWords", "retractedFigures", "inlineMetricPatterns"]) {
    if (!Array.isArray(config[key])) {
      errors.push(`${key} must be an array`);
      continue;
    }
    for (const entry of config[key]) {
      if (!entry || typeof entry.id !== "string" || typeof entry.pattern !== "string") {
        errors.push(`${key} entries need id and pattern`);
        continue;
      }
      try {
        new RegExp(entry.pattern, entry.flags ?? "");
      } catch (error) {
        errors.push(`${key}.${entry.id}: invalid pattern (${error.message})`);
      }
    }
  }
  if (!Array.isArray(config.competitorNames)) errors.push("competitorNames must be an array");
  if (!Array.isArray(config.oneProductForbidden)) errors.push("oneProductForbidden must be an array");
  if (!Array.isArray(config.allowedMetricPaths)) errors.push("allowedMetricPaths must be an array");
  if (!config.repos || typeof config.repos !== "object") errors.push("repos must be an object");
  else {
    for (const [name, repo] of Object.entries(config.repos)) {
      if (!Array.isArray(repo.surfaces)) {
        errors.push(`repos.${name}.surfaces must be an array`);
        continue;
      }
      for (const surface of repo.surfaces) {
        if (typeof surface.path !== "string") errors.push(`repos.${name}: surface path is required`);
        for (const rule of surface.rules ?? []) {
          if (!RULES.includes(rule)) errors.push(`repos.${name}.${surface.path}: unknown rule "${rule}"`);
        }
      }
    }
  }
  for (const entry of config.allowlist ?? []) {
    if (!entry.repo || !entry.file || !entry.rule || !entry.reason || !entry.expires) {
      errors.push("allowlist entries need repo, file, rule, reason and expires");
    }
    if (entry.rule && !RULES.includes(entry.rule)) errors.push(`allowlist: unknown rule "${entry.rule}"`);
  }
  return errors;
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function isAllowedMetricPath(relPath, config) {
  const normalized = relPath.split(path.sep).join("/");
  return (config.allowedMetricPaths ?? []).some((glob) => globToRegExp(glob).test(normalized));
}

/**
 * Split a document into prose lines: fenced code blocks are skipped, inline code
 * spans, HTML tags and URLs are stripped so percentages in markup or code do not
 * trip the copy rules.
 */
export function proseLines(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const marker = raw.match(/^\s*(```+|~~~+)/);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const cleaned = raw
      .replace(/`[^`]*`/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/\]\([^)]*\)/g, "]");
    out.push({ line: i + 1, raw, text: cleaned });
  }
  return out;
}

function finding(repo, file, line, rule, message, excerpt) {
  return { repo, file, line, rule, message, excerpt: (excerpt ?? "").trim().slice(0, 160) };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

function standaloneCount(lines, needle) {
  let count = 0;
  for (const { raw } of lines) {
    const trimmed = raw.trim().replace(/^[>*\-]\s*/, "").trim();
    if (trimmed === needle) count++;
  }
  return count;
}

export function checkSurface(repoName, root, surface, config) {
  const findings = [];
  const file = surface.path;
  const absolute = path.join(root, file);
  if (!fs.existsSync(absolute)) {
    findings.push(finding(repoName, file, 0, "missing-surface", "narrative surface does not exist", file));
    return findings;
  }
  const text = fs.readFileSync(absolute, "utf8");
  const lines = proseLines(text);
  const rules = new Set(surface.rules ?? []);

  if (rules.has("banned-word")) {
    for (const entry of config.bannedWords ?? []) {
      const re = new RegExp(entry.pattern, entry.flags ?? "i");
      for (const { line, text: prose } of lines) {
        const match = prose.match(re);
        if (match) findings.push(finding(repoName, file, line, "banned-word", `banned word "${match[0]}" (${entry.id})`, prose));
      }
    }
  }

  if (rules.has("em-dash")) {
    for (const { line, raw, text: prose } of lines) {
      if (prose.includes("\u2014") || raw.includes("\u2014")) {
        findings.push(finding(repoName, file, line, "em-dash", "em dash U+2014 on a narrative surface", raw));
      }
    }
  }

  if (rules.has("category-line")) {
    const total = countOccurrences(text, config.categoryLine);
    const standalone = standaloneCount(lines, config.categoryLine);
    if (total === 0) {
      findings.push(finding(repoName, file, 0, "category-line", "verbatim category line is missing", config.categoryLine));
    } else if (standalone > 1) {
      findings.push(finding(repoName, file, 0, "category-line", `category line appears standalone ${standalone} times (expected at most 1)`, config.categoryLine));
    }
  }

  if (rules.has("one-liner")) {
    const total = countOccurrences(text, config.oneLiner);
    const standalone = standaloneCount(lines, config.oneLiner);
    if (total === 0) {
      findings.push(finding(repoName, file, 0, "one-liner", "verbatim one-liner is missing", config.oneLiner));
    } else if (standalone > 1) {
      findings.push(finding(repoName, file, 0, "one-liner", `one-liner appears standalone ${standalone} times (expected at most 1)`, config.oneLiner));
    }
  }

  if (rules.has("one-product")) {
    for (const phrase of config.oneProductForbidden ?? []) {
      const re = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      for (const { line, text: prose } of lines) {
        if (re.test(prose)) findings.push(finding(repoName, file, line, "one-product", `one-product framing violated: "${phrase}"`, prose));
      }
    }
  }

  if (rules.has("retracted-figure")) {
    for (const entry of config.retractedFigures ?? []) {
      const re = new RegExp(entry.pattern, entry.flags ?? "");
      for (const { line, text: prose } of lines) {
        const match = prose.match(re);
        if (match) findings.push(finding(repoName, file, line, "retracted-figure", `retracted figure "${match[0]}" (${entry.id})`, prose));
      }
    }
  }

  if (rules.has("competitor-name")) {
    for (const name of config.competitorNames ?? []) {
      const re = new RegExp(`(?<![A-Za-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`);
      for (const { line, text: prose } of lines) {
        if (re.test(prose)) findings.push(finding(repoName, file, line, "competitor-name", `competitor name "${name}"`, prose));
      }
    }
  }

  if (rules.has("inline-metric") && !isAllowedMetricPath(file, config)) {
    for (const entry of config.inlineMetricPatterns ?? []) {
      const re = new RegExp(entry.pattern, entry.flags ?? "");
      for (const { line, text: prose } of lines) {
        const match = prose.match(re);
        if (match) findings.push(finding(repoName, file, line, "inline-metric", `inline metric "${match[0]}" (${entry.id}) outside allowed paths`, prose));
      }
    }
  }

  return findings;
}

export function checkRepo(root, repoName, config) {
  const repo = config.repos?.[repoName];
  if (!repo) return { error: `unknown repo "${repoName}" (known: ${Object.keys(config.repos ?? {}).join(", ")})`, findings: [] };
  const findings = [];
  for (const surface of repo.surfaces ?? []) findings.push(...checkSurface(repoName, root, surface, config));
  return { error: null, findings };
}

export function checkDiff(root, base, config, repoName = "diff") {
  const findings = [];
  let diff;
  try {
    diff = execFileSync("git", ["-C", root, "diff", "--unified=0", "--no-color", `${base}...HEAD`, "--", "."], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    return { error: `git diff against ${base} failed: ${error.message}`, findings };
  }
  let current = null;
  let lineNo = 0;
  for (const line of diff.split(/\r?\n/)) {
    const header = line.match(/^\+\+\+ b\/(.+)$/);
    if (header) {
      current = header[1];
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (!current || !line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    const thisLine = lineNo++;
    if (isAllowedMetricPath(current, config)) continue;
    const prose = added.replace(/`[^`]*`/g, " ").replace(/<[^>]+>/g, " ").replace(/https?:\/\/\S+/g, " ");
    for (const entry of config.inlineMetricPatterns ?? []) {
      const match = prose.match(new RegExp(entry.pattern, entry.flags ?? ""));
      if (match) findings.push(finding(repoName, current, thisLine, "inline-metric", `added inline metric "${match[0]}" (${entry.id}) outside allowed paths`, added));
    }
    for (const entry of config.retractedFigures ?? []) {
      const match = prose.match(new RegExp(entry.pattern, entry.flags ?? ""));
      if (match) findings.push(finding(repoName, current, thisLine, "retracted-figure", `added retracted figure "${match[0]}" (${entry.id})`, added));
    }
    for (const name of config.competitorNames ?? []) {
      const re = new RegExp(`(?<![A-Za-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`);
      if (re.test(prose)) findings.push(finding(repoName, current, thisLine, "competitor-name", `added competitor name "${name}"`, added));
    }
  }
  return { error: null, findings };
}

export function applyAllowlist(findings, config, today, repoName = null) {
  const entries = config.allowlist ?? [];
  const kept = [];
  const used = new Set();
  const problems = [];
  for (const item of findings) {
    const index = entries.findIndex(
      (entry) => entry.repo === item.repo && entry.file === item.file && entry.rule === item.rule && (!entry.match || item.message.includes(entry.match) || item.excerpt.includes(entry.match)),
    );
    if (index === -1) {
      kept.push(item);
      continue;
    }
    used.add(index);
    const entry = entries[index];
    if (entry.expires && entry.expires < today) {
      problems.push(finding(item.repo, item.file, item.line, "allowlist-expired", `allowlist entry expired on ${entry.expires}: ${entry.reason}`, item.excerpt));
    }
  }
  entries.forEach((entry, index) => {
    if (repoName && entry.repo !== repoName) return;
    if (!used.has(index)) {
      problems.push(finding(entry.repo, entry.file, 0, "allowlist-stale", `allowlist entry matches nothing: ${entry.reason}`, entry.file));
    }
  });
  return { findings: [...kept, ...problems], suppressed: used.size };
}

export function renderSummary(repoName, findings, suppressed) {
  const lines = [];
  lines.push(`## Docs truth and freeze gate (${repoName})`);
  lines.push("");
  if (findings.length === 0) {
    lines.push(`Clean: 0 findings${suppressed ? `, ${suppressed} allowlisted` : ""}.`);
    return lines.join("\n");
  }
  lines.push(`${findings.length} finding${findings.length === 1 ? "" : "s"}${suppressed ? `, ${suppressed} allowlisted` : ""}:`);
  lines.push("");
  for (const item of findings) {
    lines.push(`- \`${item.file}:${item.line}\` **${item.rule}** ${item.message}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { repo: ".", name: "", config: DEFAULT_CONFIG, json: false, summary: false, today: new Date().toISOString().slice(0, 10), diffBase: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") args.repo = argv[++i];
    else if (arg === "--name") args.name = argv[++i];
    else if (arg === "--config") args.config = argv[++i];
    else if (arg === "--json") args.json = true;
    else if (arg === "--summary") args.summary = true;
    else if (arg === "--today") args.today = argv[++i];
    else if (arg === "--diff-base") args.diffBase = argv[++i];
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`docs-freeze-gate: ${error.message}`);
    return 2;
  }
  if (args.help) {
    console.log("usage: node scripts/docs-freeze-gate.mjs --repo <dir> --name <repo> [--config <path>] [--json] [--summary] [--today YYYY-MM-DD] [--diff-base <ref>]");
    return 0;
  }
  if (!args.name) {
    console.error("docs-freeze-gate: --name <repo> is required");
    return 2;
  }
  let config;
  try {
    config = loadConfig(args.config);
  } catch (error) {
    console.error(`docs-freeze-gate: cannot read config ${args.config}: ${error.message}`);
    return 2;
  }
  const errors = validateConfig(config);
  if (errors.length > 0) {
    console.error(`docs-freeze-gate: invalid config:\n  ${errors.join("\n  ")}`);
    return 2;
  }
  const root = path.resolve(args.repo);
  const result = checkRepo(root, args.name, config);
  if (result.error) {
    console.error(`docs-freeze-gate: ${result.error}`);
    return 2;
  }
  let findings = result.findings;
  if (args.diffBase) {
    const diff = checkDiff(root, args.diffBase, config, args.name);
    if (diff.error) {
      console.error(`docs-freeze-gate: ${diff.error}`);
      return 2;
    }
    findings = [...findings, ...diff.findings];
  }
  const { findings: finalFindings, suppressed } = applyAllowlist(findings, config, args.today, args.name);
  if (args.json) {
    console.log(JSON.stringify({ repo: args.name, clean: finalFindings.length === 0, suppressed, findings: finalFindings }, null, 2));
  } else if (args.summary) {
    console.log(renderSummary(args.name, finalFindings, suppressed));
  } else if (finalFindings.length === 0) {
    console.log(`docs-freeze-gate: ${args.name} clean (${suppressed} allowlisted)`);
  } else {
    for (const item of finalFindings) console.log(`${item.file}:${item.line}: ${item.rule}: ${item.message}`);
    console.log(`docs-freeze-gate: ${args.name} has ${finalFindings.length} finding(s)`);
  }
  return finalFindings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
