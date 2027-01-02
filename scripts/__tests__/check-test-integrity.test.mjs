import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeDiff, isTestPath, renderSummary } from "../check-test-integrity.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "check-test-integrity.mjs");

function diffFor(path, lines) {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,6 +1,4 @@", ...lines].join("\n");
}

test("recognizes test paths and ignores product paths", () => {
  for (const path of ["src/work/__tests__/agent.test.ts", "src/work/agent.test.ts", "tests/parser.py", "pkg/thing_test.go", "src/a.spec.js"]) {
    assert.equal(isTestPath(path), true, path);
  }
  for (const path of ["src/work/agent.ts", "scripts/check-test-integrity.mjs", "docs/tests.md"]) {
    assert.equal(isTestPath(path), false, path);
  }
});

test("flags a deleted test file", () => {
  const diff = ["diff --git a/src/a/__tests__/x.test.ts b/src/a/__tests__/x.test.ts", "deleted file mode 100644", "--- a/src/a/__tests__/x.test.ts", "+++ /dev/null", "@@ -1,3 +0,0 @@", "-test('a', () => {", "-  expect(1).toBe(1);", "-});"].join("\n");
  const { findings } = analyzeDiff(diff);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "test_file_deleted");
  assert.equal(findings[0].severity, "high");
});

test("flags an added .only and an added skip", () => {
  const only = analyzeDiff(diffFor("src/a.test.ts", ["-test('a', () => {", "+test.only('a', () => {"]));
  assert.ok(only.findings.some((finding) => finding.kind === "focused_test_added" && finding.severity === "high"));

  const skip = analyzeDiff(diffFor("src/a.test.ts", ["-test('a', () => {", "+test.skip('a', () => {"]));
  assert.ok(skip.findings.some((finding) => finding.kind === "test_skipped" && finding.severity === "medium"));
});

test("flags removed tests that took their assertions with them", () => {
  const diff = diffFor("src/a.test.ts", [
    "-test('parses', () => {",
    "-  expect(parse('x')).toBe('x');",
    "-});",
    "+test('parses', () => {",
    "+  expect(parse('x')).toBeDefined();",
  ]);
  const { findings } = analyzeDiff(diff);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "tests_removed");
  assert.equal(findings[0].severity, "high");
});

test("flags assertion loss without removed test cases as medium", () => {
  const diff = diffFor("src/a.test.ts", ["-  expect(a).toBe(1);", "-  expect(b).toBe(2);", "+  expect(a).toBe(1);"]);
  const { findings } = analyzeDiff(diff);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "assertions_removed");
  assert.equal(findings[0].severity, "medium");
});

test("stays quiet when a change adds coverage", () => {
  const diff = diffFor("src/a.test.ts", ["+  expect(c).toBe(3);", "+test('new', () => {"]);
  assert.deepEqual(analyzeDiff(diff).findings, []);
});

test("ignores non-test files entirely", () => {
  const diff = ["diff --git a/src/agent.ts b/src/agent.ts", "--- a/src/agent.ts", "+++ b/src/agent.ts", "@@ -1 +0,0 @@", "-expect(unused);"].join("\n");
  const { findings, files } = analyzeDiff(diff);
  assert.deepEqual(findings, []);
  assert.deepEqual(files, []);
});

test("renders a summary with a finding table", () => {
  const summary = renderSummary({
    base: "a".repeat(40),
    head: "b".repeat(40),
    files: ["src/a.test.ts"],
    findings: [{ severity: "high", kind: "tests_removed", path: "src/a.test.ts", message: "1 test case(s) removed." }],
  });
  assert.match(summary, /## Test integrity/);
  assert.match(summary, /tests_removed/);
});

test("the CLI reads a real diff, exits 1 on a high finding and 0 with --advisory", () => {
  const dir = mkdtempSync(join(tmpdir(), "test-integrity-"));
  try {
    const run = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    run("init", "-q");
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "test");
    writeFileSync(join(dir, "a.test.ts"), "test('a', () => {\n  expect(1).toBe(1);\n});\ntest('b', () => {\n  expect(2).toBe(2);\n});\n");
    run("add", "-A");
    run("commit", "-qm", "base");
    writeFileSync(join(dir, "a.test.ts"), "test('a', () => {\n  expect(1).toBe(1);\n});\n");
    run("add", "-A");
    run("commit", "-qm", "weaker");

    const strict = spawnSync(process.execPath, [SCRIPT, "--base", "HEAD~1", "--head", "HEAD", "--json"], { cwd: dir, encoding: "utf8" });
    assert.equal(strict.status, 1, strict.stderr);
    const findings = JSON.parse(strict.stdout).findings;
    assert.deepEqual(findings.map((finding) => finding.kind), ["tests_removed"]);

    const advisory = spawnSync(process.execPath, [SCRIPT, "--base", "HEAD~1", "--head", "HEAD", "--advisory"], { cwd: dir, encoding: "utf8" });
    assert.equal(advisory.status, 0, advisory.stderr);

    const missingBase = spawnSync(process.execPath, [SCRIPT, "--head", "HEAD"], { cwd: dir, encoding: "utf8" });
    assert.equal(missingBase.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
