#!/usr/bin/env node
/** Offline tests for scripts/crypto-review-harness.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(REPO_ROOT, "scripts/crypto-review-harness.mjs");
const DIST_INDEX = join(REPO_ROOT, "dist", "receipts", "index.js");

test("the harness script parses and prints usage", () => {
  const syntax = spawnSync(process.execPath, ["--check", SCRIPT], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node crypto-review-harness\.mjs/);
});

test("the harness passes its offline checks against the built receipts module", (t) => {
  if (!existsSync(DIST_INDEX)) {
    t.skip("needs_built_cli: dist/receipts/index.js is absent; run npm run build first");
    return;
  }
  const outDir = mkdtempSync(join(tmpdir(), "dirgha-crypto-harness-test-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [SCRIPT, "--repo", REPO_ROOT, "--out", outDir, "--skip-rust", "--skip-cli"],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(readFileSync(join(outDir, "crypto-review-report.json"), "utf8"));
  assert.equal(report.summary.failed, 0);
  assert.ok(report.summary.passed >= 40, `expected the offline checks to run, got ${report.summary.passed}`);
  assert.deepEqual(report.findings, []);
  const m11 = report.results.find((entry) => entry.id === "M-11");
  assert.ok(m11 && m11.pass === true, "CR-01 regression check must pass");
  assert.match(m11.name, /CR-01 regression/);
});
