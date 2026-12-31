/** Tests for scripts/report-index.mjs — run: node --test scripts/report-index.test.mjs */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReportIndex, renderReportIndex } from "./report-index.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "report-index.mjs");

function makeDrive(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-index-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const FIXTURE = {
  "2026-12-30-arniko-audit.md": "# Arniko audit\n",
  "2026-12-20-old-audit.md": "# Old audit\n",
  "2026-12-31-release-plan.md": "---\ntaxonomy: release\ncurrent: true\n---\n# Release plan\n",
  "2026-12-29-research-study.md": "# Study | with pipe\n",
  "notes.md": "# Undated note\n",
};

test("classifies reports, flags current ones and renders the index", (t) => {
  const root = makeDrive(t, FIXTURE);
  const { entries, newest } = buildReportIndex({ root });
  assert.equal(newest, "2026-12-31");
  assert.deepEqual(Object.fromEntries(entries.map((e) => [e.path, [e.taxonomy, e.current]])), {
    "2026-12-20-old-audit.md": ["audit", false],
    "2026-12-29-research-study.md": ["research", true],
    "2026-12-30-arniko-audit.md": ["audit", true],
    "2026-12-31-release-plan.md": ["release", true],
    "notes.md": ["general", false],
  });
  const narrow = buildReportIndex({ root, currentDays: 1 }).entries;
  assert.equal(narrow.find((e) => e.path === "2026-12-30-arniko-audit.md").current, false);
  assert.equal(narrow.find((e) => e.path === "2026-12-31-release-plan.md").current, true);
  const rendered = renderReportIndex(buildReportIndex({ root }));
  assert.match(rendered, /\| audit \| 2 \| 1 \|/);
  assert.match(rendered, /\| research \| 1 \| 1 \|/);
  assert.match(rendered, /\[2026-12-30-arniko-audit\.md\]\(2026-12-30-arniko-audit\.md\) \| 2026-12-30 \| current \|/);
  assert.match(rendered, /\[2026-12-20-old-audit\.md\]\(2026-12-20-old-audit\.md\) \| 2026-12-20 \| stale \|/);
  assert.match(rendered, /\| Study \/ with pipe \|/);
});

test("--write writes INDEX.md and --check fails until it is current", (t) => {
  const root = makeDrive(t, FIXTURE);
  const run = (args) => spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
  const missing = run(["--check"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /INDEX\.md is missing/);
  const written = run(["--write"]);
  assert.equal(written.status, 0);
  assert.match(written.stdout, /wrote INDEX\.md \(5 reports\)/);
  assert.equal(fs.readFileSync(path.join(root, "INDEX.md"), "utf8"), renderReportIndex(buildReportIndex({ root })));
  const check = run(["--check"]);
  assert.equal(check.status, 0);
  assert.match(check.stdout, /INDEX\.md is current \(5 reports\)/);
});
