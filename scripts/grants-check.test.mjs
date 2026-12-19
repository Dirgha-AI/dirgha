/**
 * Tests for scripts/grants-check.mjs — run with:
 *   node --test scripts/grants-check.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPack, loadPack } from "./grants-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const SCRIPT = path.join(HERE, "grants-check.mjs");

/** A minimal, valid pack used as the base for good/bad fixture tests. */
function goodPack() {
  const submissions = Array.from(
    { length: 6 },
    (_, i) => `## ${i + 1}. Program ${i + 1}

Fit: matches the public-good mission.

Requirements:
- [ ] public repository

Draft short answer: We ask [OWNER: amount] for the work.

Status: draft - not submitted
`,
  ).join("\n");
  return {
    "ONE-PAGER.md": `# One-pager

## Problem
Concentration of AI capability and records.

## Product
One Dirgha with modules.

## Wedge
Governed AI teammates in ten minutes.

## Evidence
See EVIDENCE-PACK.md.

## Team
[OWNER: team details]

## Ask
[OWNER: raise amount]
`,
    "EVIDENCE-PACK.md": `# Evidence pack

## What we cannot claim yet
No independent audit yet. [OWNER: audit date]
`,
    "SUBMISSIONS.md": `# Submissions

${submissions}`,
    "DEADLINES.md": `# Deadlines

## Calendar

| Program | Deadline |
|---|---|
| One | 2027-01-03 [VERIFY: funder page] |
`,
  };
}

/** Good pack with one violation per rule we want to exercise. */
function brokenPack() {
  const files = goodPack();
  files["ONE-PAGER.md"] = files["ONE-PAGER.md"]
    .replace("## Ask", "## Contact")
    .replace("[OWNER: raise amount]", "[OWNER:]")
    .replace("[OWNER: team details]", "[OWNER: team details")
    .replace("Concentration of AI capability and records.", "Concentration of AI capability and records.\n\nWe have 519 tests.");
  files["SUBMISSIONS.md"] = files["SUBMISSIONS.md"]
    .replace("Draft short answer: We ask [OWNER: amount] for the work.\n\n", "")
    .replace("Status: draft - not submitted", "Status: submitted");
  files["DEADLINES.md"] = files["DEADLINES.md"].replace("[VERIFY: funder page]", "");
  return files;
}

test("good fixture passes, has six programs and lists placeholders", () => {
  const result = checkPack(goodPack());
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
  assert.deepEqual(
    result.programs.map((p) => p.index),
    [1, 2, 3, 4, 5, 6],
  );
  assert.ok(result.placeholders.length >= 8, `placeholders listed: ${result.placeholders.length}`);
  assert.ok(result.placeholders.every((p) => p.text.startsWith("[OWNER: ")));
});

test("the committed docs/grants pack passes", () => {
  const result = checkPack(loadPack(path.join(ROOT, "docs", "grants")));
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
  assert.equal(result.programs.length, 6);
  for (const program of result.programs) assert.match(program.title, /\S/);
});

test("bad fixture reports one error per broken rule", () => {
  const result = checkPack(brokenPack());
  assert.equal(result.ok, false);
  const rules = new Set(result.errors.map((e) => e.rule));
  for (const rule of [
    "missing-section",
    "empty-placeholder",
    "unclosed-placeholder",
    "unsupported-number",
    "missing-draft",
    "submission-status",
    "missing-verify",
  ]) {
    assert.ok(rules.has(rule), `expected rule ${rule}; got ${[...rules].join(", ")}`);
  }
});

test("a numeric claim passes only with a source marker on the same line", () => {
  const files = goodPack();
  files["ONE-PAGER.md"] += "\nWe have 519 tests.\n";
  const unmarked = checkPack(files);
  assert.ok(unmarked.errors.some((e) => e.rule === "unsupported-number"));

  files["ONE-PAGER.md"] = files["ONE-PAGER.md"].replace(
    "We have 519 tests.\n",
    "We have 519 tests [src: npm test, 2026-12-19].\n",
  );
  const marked = checkPack(files);
  assert.equal(marked.ok, true, JSON.stringify(marked.errors, null, 2));
});

test("missing documents and non-string content fail", () => {
  const result = checkPack({ "ONE-PAGER.md": 42 });
  assert.equal(result.ok, false);
  const rules = result.errors.map((e) => e.rule);
  assert.ok(rules.includes("missing-document"));
  assert.ok(rules.includes("invalid-document"));
});

test("CLI --json on the real pack exits 0 with parseable output", () => {
  const res = spawnSync(process.execPath, [SCRIPT, "--json"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.programs.length, 6);
});

test("CLI on a broken pack exits 1 and prints FAIL", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grants-check-"));
  try {
    for (const [name, content] of Object.entries(brokenPack())) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    const res = spawnSync(process.execPath, [SCRIPT, "--dir", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /grants-check: FAIL/);
    assert.match(res.stdout, /unsupported-number/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI usage error exits 2", () => {
  const res = spawnSync(process.execPath, [SCRIPT, "--nope"], { encoding: "utf8" });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unknown argument/);
});
