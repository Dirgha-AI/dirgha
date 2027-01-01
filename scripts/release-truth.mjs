#!/usr/bin/env node
/**
 * release-truth.mjs — fail on version, manifest, naming and doc drift.
 *
 * The release pack is only useful if it describes the release that is about
 * to ship. This gate ties the security and trust documents to `package.json`
 * and the module manifest, and refuses the stale claims that have already
 * slipped through once:
 *
 *   - version sources agree: package.json, package-lock.json, the module
 *     manifest (validated by check-modules-manifest.mjs), the latest
 *     docs/compatibility manifest, the docs/MODULES.md table and the
 *     docs/RELEASES.md install hints (an unpublished package is not an
 *     install command);
 *   - every security and trust document carries a release pointer equal to
 *     package.json's version, and no scoped doc carries a stale
 *     `CHANGELOG.md` / claim-marker / `Dirgha X.Y.Z` pointer;
 *   - known stale negative claims (quorum, retention sweep, WebAuthn/TOTP
 *     step-up, desktop contract counts, "no telemetry") do not reappear;
 *   - retracted figures (and the retracted CodeQL pair) never appear in a
 *     public markdown doc;
 *   - the publish workflow trigger and the security overview agree;
 *   - no security or trust document is an orphan in docs/EVIDENCE-INDEX.md,
 *     the index is current and the orphan budget is respected;
 *   - docs-truth passes (links, markers, versions, qualitative claims).
 *
 * Usage:
 *   node scripts/release-truth.mjs [--root <dir>] [--json] [--no-git]
 *
 * Exit codes: 0 every check passed, 1 at least one finding, 2 usage error.
 * Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocs } from "./docs-truth.mjs";
import {
  INDEX_PATH,
  buildEvidenceIndex,
  countOrphans,
  indexEntryProblems,
} from "./evidence-index.mjs";
import { validateModulesManifest } from "./check-modules-manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");

const SECURITY_POINTERS = [
  {
    file: "docs/security/OVERVIEW.md",
    pattern: /`CHANGELOG\.md`:\s*`(\d+\.\d+\.\d+)`/,
    label: "security overview release pointer",
  },
  {
    file: "docs/security/DATA-FLOW.md",
    pattern: /`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "data-flow release pointer",
  },
  {
    file: "docs/security/DISCLOSURE.md",
    pattern: /`CHANGELOG\.md`:\s*`(\d+\.\d+\.\d+)`/,
    label: "disclosure release pointer",
  },
  {
    file: "docs/security/DISCLOSURE.md",
    pattern: /<!--\s*claim:\s*version=(\d+\.\d+\.\d+)\s*-->/,
    label: "disclosure claim marker",
  },
  {
    file: "docs/security/QUESTIONNAIRE.md",
    pattern: /Last reviewed against `CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "questionnaire review pointer",
  },
  {
    file: "docs/security/SECURITY-QUESTIONNAIRE.md",
    pattern: /`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "security questionnaire review pointer",
  },
  {
    file: "docs/trust/SELF-EVALUATION.md",
    pattern: /\*\*Release pointer:\*\*\s*`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "self-evaluation release pointer",
  },
  {
    file: "docs/trust/SLSA-BUILD-L2.md",
    pattern: /\*\*Release pointer:\*\*\s*`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "SLSA declaration release pointer",
  },
  {
    file: "docs/trust/CSA-STAR-L1.md",
    pattern: /\*\*Release pointer:\*\*\s*`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "CSA STAR release pointer",
  },
  {
    file: "docs/trust/CSA-STAR-FOR-AI-L1.md",
    pattern: /\*\*Release pointer:\*\*\s*`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/,
    label: "CSA STAR for AI release pointer",
  },
];

const STALE_CLAIMS = [
  {
    pattern: /multi-steward and k-of-n approval are not shipped/i,
    reason: "optional m-of-n quorum exists on the control-plane approval queue",
  },
  {
    pattern: /Multi-steward routing and k-of-n approvals are not shipped/i,
    reason: "optional m-of-n quorum exists on the control-plane approval queue",
  },
  {
    pattern: /multi-approver k-of-n wiring from Dirgha Guard is scheduled/i,
    reason: "optional m-of-n quorum exists on the control-plane approval queue",
  },
  {
    pattern: /no automatic retention\/purge for traces, scans or approvals/i,
    reason: "the retention sweep covers expired approvals after grace",
  },
  {
    pattern: /No automatic retention or purge for traces, scans, approvals, sessions, events, users or workspaces/i,
    reason: "the retention sweep covers expired approvals, dead sessions and the event replay stream",
  },
  {
    pattern: /No automatic retention for most control-plane tables/i,
    reason: "the retention sweep covers expired and terminal operational rows",
  },
  {
    pattern: /no automatic retention for most tables/i,
    reason: "the retention sweep covers expired and terminal operational rows",
  },
  {
    pattern: /No automatic retention\/purge; traces are append-only/i,
    reason: "expired approvals are swept after grace; traces remain append-only",
  },
  {
    pattern: /expired rows stop authenticating but are not auto-deleted/i,
    reason: "dead sessions are swept after DIRGHA_RETENTION_ACCESS_DAYS",
  },
  {
    pattern: /wiring real WebAuthn\/TOTP verifiers behind the `StepUpVerifier` hook remains a follow-up/i,
    reason: "TOTP and WebAuthn step-up verifiers are wired",
  },
  {
    pattern: /\b15 of 115\b|\b15\/115\b/,
    reason: "the desktop contract inventory is 136 declared / 94 called / 106 implemented / 0 delegated",
  },
  {
    pattern: /\bno telemetry\b/i,
    reason: "telemetry is off by default; audit sync is opt-in per gateway",
  },
];

/** Retracted figures that must never appear in a public doc, page or pitch. */
const RETRACTED_FIGURES = [
  "59.3%",
  "15.8%",
  "42.9%",
  "30.2%",
  "68.3%",
  "18.4%",
  "19.2%",
  "93.9%",
  "93.8%",
  "23.2%",
  "80.9%",
  "38.6%",
  "40.1%",
];

const SCOPED_FILES = [
  "README.md",
  "SECURITY.md",
  "SUPPORT.md",
  "docs/KNOWN-LIMITS.md",
  "docs/ARCHITECTURE.md",
  "docs/safety.md",
  "docs/APPROVALS.md",
  "docs/MODULES.md",
  "docs/RELEASES.md",
];
const SCOPED_DIRS = ["docs/security", "docs/trust", "docs/privacy", "docs/operations"];

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return null;
  }
}

function readJson(root, rel) {
  const text = readText(root, rel);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Collapse whitespace runs to one space and keep a map back to the source offset. */
function normalizeWithMap(text) {
  let norm = "";
  const map = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      const start = i;
      while (i < text.length && /\s/.test(text[i])) i += 1;
      norm += " ";
      map.push(start);
    } else {
      norm += text[i];
      map.push(i);
      i += 1;
    }
  }
  return { norm, map };
}

function normalizedLine(text, needle) {
  const { norm, map } = normalizeWithMap(text);
  const index = norm.indexOf(needle);
  if (index === -1) return -1;
  return lineOf(text, map[index]);
}

function walkMarkdown(root, relativeDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = path.posix.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      walkMarkdown(root, rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(rel);
    }
  }
  return out;
}

function scopedFiles(root) {
  const files = [];
  for (const rel of SCOPED_FILES) {
    if (fs.existsSync(path.join(root, rel))) files.push(rel);
  }
  for (const dir of SCOPED_DIRS) walkMarkdown(root, dir, files);
  return [...new Set(files)].sort();
}

function latestCompatibilityManifest(root) {
  const dir = path.join(root, "docs", "compatibility");
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => /^manifest-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  const name = names[names.length - 1];
  return { name, rel: `docs/compatibility/${name}`, data: readJson(root, `docs/compatibility/${name}`) };
}

function checkVersionSources(root, version, findings) {
  const lock = readJson(root, "package-lock.json");
  if (lock) {
    const lockVersion = lock.version ?? lock.packages?.[""]?.version;
    if (lockVersion && lockVersion !== version) {
      findings.push({
        kind: "version",
        file: "package-lock.json",
        line: 0,
        message: `lockfile version ${lockVersion} does not match package.json ${version}`,
      });
    }
  }

  const manifest = readJson(root, "modules.manifest.json");
  if (!manifest) {
    findings.push({
      kind: "manifest",
      file: "modules.manifest.json",
      line: 0,
      message: "modules.manifest.json is missing or unreadable",
    });
    return;
  }
  const { errors } = validateModulesManifest(manifest, { root, checkDocs: true });
  for (const error of errors) {
    findings.push({ kind: "manifest", file: "modules.manifest.json", line: 0, message: error });
  }
  const modules = Array.isArray(manifest.modules) ? manifest.modules : [];
  const byId = new Map(modules.map((m) => [m.id, m]));

  const compat = latestCompatibilityManifest(root);
  if (compat && compat.data) {
    const dirghaVersion = compat.data.dirgha?.version;
    if (dirghaVersion !== version) {
      findings.push({
        kind: "compat",
        file: compat.rel,
        line: 0,
        message: `dirgha.version ${dirghaVersion ?? "(missing)"} does not match package.json ${version}`,
      });
    }
    for (const [product, moduleId] of [
      ["lokahi", "guard"],
      ["arniko", "scan"],
      ["abundance", "pay"],
    ]) {
      const expected = byId.get(moduleId)?.version;
      const actual = compat.data.products?.[product]?.packageVersion;
      if (expected && actual !== expected) {
        findings.push({
          kind: "compat",
          file: compat.rel,
          line: 0,
          message: `products.${product}.packageVersion ${actual ?? "(missing)"} does not match modules.manifest.json ${moduleId} ${expected}`,
        });
      }
    }
    const compatReadme = readText(root, "docs/compatibility/README.md") ?? "";
    if (!compatReadme.includes(compat.name)) {
      findings.push({
        kind: "compat",
        file: "docs/compatibility/README.md",
        line: 0,
        message: `does not point at the latest compatibility manifest ${compat.name}`,
      });
    }
  }

  const modulesDoc = readText(root, "docs/MODULES.md") ?? "";
  for (const mod of modules) {
    if (!mod || typeof mod.id !== "string") continue;
    const row = modulesDoc
      .split("\n")
      .find((line) => line.startsWith(`| \`${mod.id}\` |`));
    if (!row) {
      findings.push({
        kind: "modules-doc",
        file: "docs/MODULES.md",
        line: 0,
        message: `module table has no row for ${mod.id}`,
      });
      continue;
    }
    const cells = row.split("|").map((cell) => cell.trim());
    const tableVersion = cells[5];
    if (tableVersion !== String(mod.version)) {
      findings.push({
        kind: "modules-doc",
        file: "docs/MODULES.md",
        line: 0,
        message: `module ${mod.id} table version ${tableVersion} does not match modules.manifest.json ${mod.version}`,
      });
    }
  }

  const releasesDoc = readText(root, "docs/RELEASES.md") ?? "";
  for (const mod of modules) {
    if (!mod || typeof mod !== "object") continue;
    const hint = `${mod.install ?? ""} ${mod.source ?? ""}`;
    if (!/publish pending|not yet published|not published|no package index/i.test(hint)) continue;
    const packages = new Set(hint.match(/@dirgha\/[a-z0-9-]+|dirgha-[a-z0-9-]+/g) ?? []);
    for (const pkg of packages) {
      for (const command of [`npm install -g ${pkg}`, `pip install ${pkg}`]) {
        const line = normalizedLine(releasesDoc, command);
        if (line !== -1) {
          findings.push({
            kind: "install-claim",
            file: "docs/RELEASES.md",
            line,
            message: `"${command}" presents ${pkg} as installable, but modules.manifest.json says ${mod.id} is not published`,
          });
        }
      }
    }
  }
}

function checkReleasePointers(root, version, findings) {
  for (const pointer of SECURITY_POINTERS) {
    const text = readText(root, pointer.file);
    if (text === null) {
      findings.push({
        kind: "pointer-missing",
        file: pointer.file,
        line: 0,
        message: `${pointer.label}: file is missing`,
      });
      continue;
    }
    const match = pointer.pattern.exec(text);
    if (!match) {
      findings.push({
        kind: "pointer-missing",
        file: pointer.file,
        line: 0,
        message: `${pointer.label}: no release pointer found`,
      });
      continue;
    }
    if (match[1] !== version) {
      findings.push({
        kind: "pointer-drift",
        file: pointer.file,
        line: lineOf(text, match.index),
        message: `${pointer.label} says ${match[1]}, package.json says ${version}`,
      });
    }
  }
}

function checkStaleVersions(root, version, findings) {
  const patterns = [
    { regex: /<!--\s*claim:\s*version=(\d+\.\d+\.\d+)\s*-->/g, label: "claim marker" },
    { regex: /`CHANGELOG\.md`:\s*`(\d+\.\d+\.\d+)`/g, label: "CHANGELOG pointer" },
    { regex: /`CHANGELOG\.md`\s+(\d+\.\d+\.\d+)/g, label: "CHANGELOG pointer" },
    { regex: /\bDirgha\s+v?(\d+\.\d+\.\d+)\b/g, label: "Dirgha version mention" },
  ];
  for (const file of scopedFiles(root)) {
    const text = readText(root, file);
    if (text === null) continue;
    for (const { regex, label } of patterns) {
      regex.lastIndex = 0;
      for (const match of text.matchAll(regex)) {
        if (match[1] === version) continue;
        findings.push({
          kind: "version-drift",
          file,
          line: lineOf(text, match.index),
          message: `${label} says ${match[1]}, package.json says ${version}`,
        });
      }
    }
  }
}

function checkStaleClaims(root, findings) {
  for (const file of scopedFiles(root)) {
    const text = readText(root, file);
    if (text === null) continue;
    const { norm, map } = normalizeWithMap(text);
    for (const claim of STALE_CLAIMS) {
      const match = claim.pattern.exec(norm);
      if (!match) continue;
      findings.push({
        kind: "stale-claim",
        file,
        line: lineOf(text, map[match.index]),
        message: `stale claim "${match[0]}": ${claim.reason}`,
      });
    }
  }
}

function allMarkdownFiles(root) {
  const files = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(entry.name);
  }
  walkMarkdown(root, "docs", files);
  return [...new Set(files)].sort();
}

function checkRetractedFigures(root, findings) {
  for (const file of allMarkdownFiles(root)) {
    const text = readText(root, file);
    if (text === null) continue;
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      for (const figure of RETRACTED_FIGURES) {
        const position = line.indexOf(figure);
        if (position === -1) continue;
        if (figure === "93.9%" && /\bCI\b/.test(line) && /[-–]93\.9%/.test(line)) continue;
        findings.push({
          kind: "retracted-figure",
          file,
          line: index + 1,
          message: `retracted figure ${figure} must not appear in a public doc`,
        });
      }
      const codeql = /CodeQL[^\n]{0,60}?\b(?:100%|40\.1%)/i.exec(line);
      if (codeql) {
        findings.push({
          kind: "retracted-figure",
          file,
          line: index + 1,
          message: `retracted CodeQL figure "${codeql[0]}" must not appear in a public doc`,
        });
      }
    });
  }
}

function checkPublishTrigger(root, findings) {
  const workflow = readText(root, ".github/workflows/publish.yml");
  if (workflow === null) return;
  const tagsLine = workflow.split("\n").find((line) => /^\s*tags:/.test(line)) ?? "";
  const triggersAllV = /["']v\*["']/.test(tagsLine);
  if (!triggersAllV) return;
  for (const file of ["docs/security/OVERVIEW.md", "docs/trust/CSA-STAR-L1.md"]) {
    const text = readText(root, file);
    if (text === null) continue;
    const { norm, map } = normalizeWithMap(text);
    const match = /On a `v2\.\*` tag|on v2\.x releases/.exec(norm);
    if (match) {
      findings.push({
        kind: "trigger-drift",
        file,
        line: lineOf(text, map[match.index]),
        message: `"${match[0]}" contradicts publish.yml, which triggers on v* tags`,
      });
    }
  }
}

function checkEvidence(root, findings) {
  let report;
  try {
    report = buildEvidenceIndex({ root, useGit: false });
  } catch (error) {
    findings.push({
      kind: "evidence-index",
      file: INDEX_PATH,
      line: 0,
      message: `cannot build evidence index: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  for (const problem of report.problems) {
    findings.push({
      kind: "broken-evidence-pointer",
      file: problem.doc,
      line: 0,
      message: `${problem.value}: ${problem.reason}`,
    });
  }
  for (const entry of report.entries) {
    if (entry.excluded !== undefined) continue;
    if (!entry.doc.startsWith("docs/security/") && !entry.doc.startsWith("docs/trust/")) continue;
    if (entry.tests.length === 0) {
      findings.push({
        kind: "orphan-security-doc",
        file: entry.doc,
        line: 0,
        message: "security or trust document has no backing test in docs/EVIDENCE-INDEX.md",
      });
    }
  }
  const orphans = countOrphans(report.entries);
  if (report.maxOrphans !== null && orphans > report.maxOrphans) {
    findings.push({
      kind: "orphan-budget",
      file: "docs/evidence-index.config.json",
      line: 0,
      message: `${orphans} orphans exceed the budget of ${report.maxOrphans}`,
    });
  }
  const current = readText(root, INDEX_PATH);
  if (current === null) {
    findings.push({
      kind: "evidence-index-missing",
      file: INDEX_PATH,
      line: 0,
      message: "docs/EVIDENCE-INDEX.md is missing; run node scripts/evidence-index.mjs --write",
    });
    return;
  }
  for (const problem of indexEntryProblems({ root, text: current })) {
    findings.push({
      kind: "evidence-index-entry",
      file: INDEX_PATH,
      line: 0,
      message: `${problem.reason}: ${problem.entry} -> ${problem.value}`,
    });
  }
}

function checkDocsTruth(root, useGit, findings) {
  let result;
  try {
    result = checkDocs({ root, useGit });
  } catch (error) {
    findings.push({
      kind: "docs-truth",
      file: "docs",
      line: 0,
      message: `cannot run docs-truth: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  for (const finding of result.findings) {
    findings.push({
      kind: `docs-truth:${finding.kind}`,
      file: finding.file,
      line: finding.line,
      message: finding.message,
    });
  }
}

/**
 * Run every release-truth check.
 * @returns {{ ok: boolean, version: string, findings: Array<{kind: string, file: string, line: number, message: string}> }}
 */
export function checkReleaseTruth({ root = DEFAULT_ROOT, useGit = fs.existsSync(path.join(root, ".git")) } = {}) {
  const findings = [];
  const pkg = readJson(root, "package.json");
  if (!pkg || typeof pkg.version !== "string") {
    return {
      ok: false,
      version: "",
      findings: [{ kind: "version", file: "package.json", line: 0, message: "package.json has no version" }],
    };
  }
  const version = pkg.version;
  checkVersionSources(root, version, findings);
  checkReleasePointers(root, version, findings);
  checkStaleVersions(root, version, findings);
  checkStaleClaims(root, findings);
  checkRetractedFigures(root, findings);
  checkPublishTrigger(root, findings);
  checkEvidence(root, findings);
  checkDocsTruth(root, useGit, findings);
  return { ok: findings.length === 0, version, findings };
}

function formatFinding(finding) {
  const where = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
  return `${where}: ${finding.kind}: ${finding.message}`;
}

function main(argv) {
  let root = DEFAULT_ROOT;
  let json = false;
  let useGit;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--json") json = true;
    else if (arg === "--no-git") useGit = false;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node scripts/release-truth.mjs [--root <dir>] [--json] [--no-git]\n");
      return 0;
    } else {
      process.stderr.write(`release-truth: unknown argument: ${arg}\n`);
      return 2;
    }
  }
  let result;
  try {
    result = checkReleaseTruth({ root, ...(useGit === undefined ? {} : { useGit }) });
  } catch (error) {
    process.stderr.write(`release-truth: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(`release-truth: ok (Dirgha ${result.version})\n`);
  } else {
    for (const finding of result.findings) process.stderr.write(`${formatFinding(finding)}\n`);
    process.stderr.write(`release-truth: ${result.findings.length} finding(s) at Dirgha ${result.version}\n`);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
