#!/usr/bin/env node
/**
 * Test integrity check: flag the tests a pull request weakened or removed.
 *
 * Read-only. It reads a git diff and never runs project code, so it is safe on
 * an untrusted pull request. It answers one question: did this change remove
 * coverage while keeping the checks green?
 *
 *   node scripts/check-test-integrity.mjs --base origin/main --head HEAD
 *   node scripts/check-test-integrity.mjs --base "$BASE_SHA" --head "$HEAD_SHA" --json
 *
 * Exit codes: 0 clean (or advisory), 1 high-severity findings, 2 could not read
 * the diff (missing base, not a git checkout, bad arguments).
 *
 * Limits, stated on purpose: it is a diff heuristic, not a proof. It cannot see
 * a test weakened by editing its body in place without changing the assertion
 * count, it does not execute anything, and a removed test can be a legitimate
 * change. Every finding is a lead for the reviewer, never a verdict.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const SCHEMA = "dirgha.test-integrity.v1";

const TEST_PATH = [
  /(^|\/)__tests__\//,
  /(^|\/)tests?\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]+\.py$/,
  /_test\.(py|go)$/,
];

const TEST_CASE = /^\s*(?:it|test|describe|context)(?:\.(?:each|only|skip|concurrent|todo|failing))?\s*\(/;
const SKIP_MARKER = /^\s*(?:it|test|describe|context)\.(?:skip|only|todo|failing)\s*\(|^\s*(?:xit|xdescribe|xtest)\s*\(/;
const ASSERTION = /\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(|\bt\.(?:is|deepEqual|throws|true|false|truthy|falsy)\s*\(|\b(?:toBe|toEqual|toMatch|toContain|toThrow|rejects|resolves)\b|\bself\.assert\w+\s*\(/;

export function isTestPath(path) {
  const clean = String(path ?? "").replace(/^[ab]\//, "");
  return TEST_PATH.some((pattern) => pattern.test(clean));
}

/**
 * Inspect one unified diff and return findings. Pure: no git, no disk.
 * Expects `git diff --unified=0` output.
 */
export function analyzeDiff(diffText) {
  const findings = [];
  const files = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    files.push(current.path);
    const netAssertions = current.addedAssertions - current.removedAssertions;
    if (current.deleted) {
      findings.push({
        severity: "high",
        kind: "test_file_deleted",
        path: current.path,
        message: "A test file was deleted. Restore it, or say in the pull request why its behaviour no longer needs a test.",
      });
    } else {
      if (current.addedOnly) {
        findings.push({
          severity: "high",
          kind: "focused_test_added",
          path: current.path,
          message: "`.only` was added, which silently stops every other test in the file from running.",
        });
      }
      if (current.addedSkips > 0) {
        findings.push({
          severity: "medium",
          kind: "test_skipped",
          path: current.path,
          message: `${current.addedSkips} test(s) were skipped, marked todo or focused. A skipped test is not coverage.`,
        });
      }
      if (current.removedTests > 0 && netAssertions <= 0) {
        findings.push({
          severity: "high",
          kind: "tests_removed",
          path: current.path,
          message: `${current.removedTests} test case(s) removed and assertions did not increase (${current.removedAssertions} removed, ${current.addedAssertions} added).`,
        });
      } else if (netAssertions < 0) {
        findings.push({
          severity: "medium",
          kind: "assertions_removed",
          path: current.path,
          message: `${-netAssertions} more assertion line(s) removed than added in a test file.`,
        });
      }
    }
    current = null;
  };

  for (const line of String(diffText ?? "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const path = line.replace(/^diff --git a\/.+? b\//, "");
      current = isTestPath(path)
        ? { path, deleted: false, addedOnly: false, addedSkips: 0, removedTests: 0, addedAssertions: 0, removedAssertions: 0 }
        : null;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("deleted file mode")) {
      current.deleted = true;
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      current.deleted = true;
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("similarity index") || line.startsWith("rename ")) {
      continue;
    }
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    const body = line.slice(1);
    if (line.startsWith("+")) {
      current.addedAssertions += ASSERTION.test(body) ? 1 : 0;
      if (/^\s*(?:it|test|describe|context)\.only\s*\(/.test(body)) current.addedOnly = true;
      if (SKIP_MARKER.test(body)) current.addedSkips += 1;
    } else {
      current.removedAssertions += ASSERTION.test(body) ? 1 : 0;
      if (TEST_CASE.test(body)) current.removedTests += 1;
    }
  }
  flush();
  return { files, findings };
}

export function renderSummary(report) {
  const lines = [
    "## Test integrity",
    "",
    `Checked ${report.files.length} changed test file(s) between \`${report.base}\` and \`${report.head}\`.`,
    "",
  ];
  if (report.findings.length === 0) {
    lines.push("No weakened or deleted tests found by the diff scan. This is not proof: the scan does not run the tests.");
  } else {
    lines.push("| Severity | Kind | File | Finding |", "| --- | --- | --- | --- |");
    for (const finding of report.findings) {
      lines.push(`| ${finding.severity} | ${finding.kind} | \`${finding.path}\` | ${finding.message} |`);
    }
    lines.push("", "Each row is a lead for a reviewer. A removed test can be legitimate; say why in the pull request.");
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const out = { json: false, advisory: false, base: null, head: "HEAD", summary: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") out.base = argv[++i];
    else if (arg === "--head") out.head = argv[++i];
    else if (arg === "--json") out.json = true;
    else if (arg === "--advisory") out.advisory = true;
    else if (arg === "--summary") out.summary = argv[++i];
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new Error(`unknown argument '${arg}'`);
  }
  return out;
}

function gitDiff(base, head) {
  return execFileSync("git", ["diff", "--unified=0", "--no-color", "--no-ext-diff", `${base}...${head}`, "--"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`check-test-integrity: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write("usage: check-test-integrity.mjs --base <ref> [--head <ref>] [--json] [--advisory] [--summary <file>]\n");
    return;
  }
  if (!args.base) {
    process.stderr.write("check-test-integrity: --base is required (for example origin/main or the pull request base sha)\n");
    process.exitCode = 2;
    return;
  }
  let diffText;
  try {
    diffText = gitDiff(args.base, args.head);
  } catch (error) {
    process.stderr.write(`check-test-integrity: could not read the diff for ${args.base}...${args.head}: ${String(error.stderr ?? error.message).trim()}\n`);
    process.exitCode = 2;
    return;
  }
  const { files, findings } = analyzeDiff(diffText);
  const report = {
    schemaVersion: SCHEMA,
    base: args.base,
    head: args.head,
    files,
    findings,
    ok: !findings.some((finding) => finding.severity === "high"),
  };
  const summary = renderSummary(report);
  if (args.summary) {
    try {
      appendFileSync(args.summary, summary);
    } catch {
      writeFileSync(args.summary, summary);
    }
  }
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(summary);
  if (!report.ok && !args.advisory) process.exitCode = 1;
}

const isMain = process.argv[1] && process.argv[1].endsWith("check-test-integrity.mjs");
if (isMain) main();
