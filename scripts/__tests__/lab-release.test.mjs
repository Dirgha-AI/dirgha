/** Offline tests for the dry-run Lab release planner. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createReleasePlan, RELEASE_PLAN_SCHEMA } from "../lab-release.mjs";
import { parseChangelogSections } from "../lab-release-notes.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CHANGELOG = readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8");
const VERSION = parseChangelogSections(CHANGELOG).find((section) => section.version !== "Unreleased")?.version;

function planInput(overrides = {}) {
  return {
    version: "2.2.3",
    packageName: "@dirgha/code",
    packageVersion: "2.2.3",
    changelogPath: "CHANGELOG.md",
    packages: [{ name: "@dirgha/lab-contracts", version: "0.1.0", license: "Apache-2.0" }],
    sbom: { bomFormat: "CycloneDX", specVersion: "1.5", components: 19 },
    runtime: { violations: 0, runtime_dependencies: 0, errors: [] },
    notesDate: "2026-12-19",
    notesPath: "sbom/release/notes.md",
    planPath: "sbom/release/plan.json",
    sbomPath: "sbom/release/lab-sbom.cdx.json",
    ...overrides,
  };
}

test("builds a deterministic dry-run plan that can never publish", () => {
  const plan = createReleasePlan(planInput());
  assert.equal(plan.schema, RELEASE_PLAN_SCHEMA);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.publish, false);
  assert.equal(plan.sbom.copyleft_runtime, 0);
  assert.deepEqual(plan.checks.map((check) => check.ok), [true, true, true]);
  assert.deepEqual(plan, createReleasePlan(planInput()));
});

test("refuses invalid versions, empty package sets and copyleft runtime", () => {
  assert.throws(() => createReleasePlan(planInput({ version: "latest" })), /invalid release version/);
  assert.throws(() => createReleasePlan(planInput({ packages: [] })), /no Lab packages/);
  assert.throws(
    () => createReleasePlan(planInput({ runtime: { violations: 1, runtime_dependencies: 1, errors: ["gpl dep"] } })),
    /runtime license violations/,
  );
});

test("CLI dry-run writes the plan, notes and SBOM outside the repository", () => {
  assert.ok(VERSION, "CHANGELOG needs a released version");
  const out = mkdtempSync(join(tmpdir(), "dirgha-lab-release-"));
  try {
    const run = () =>
      spawnSync(process.execPath, ["scripts/lab-release.mjs", "--dry-run", "--version", VERSION, "--out", out], {
        cwd: ROOT,
        encoding: "utf8",
      });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const plan = JSON.parse(first.stdout);
    assert.equal(plan.version, VERSION);
    assert.equal(plan.dry_run, true);
    assert.equal(plan.publish, false);
    assert.ok(plan.packages.length >= 18);
    assert.match(readFileSync(join(out, `lab-${VERSION}-release-notes.md`), "utf8"), new RegExp(`# Dirgha Lab ${VERSION.replace(/\./g, "\\.")}`));
    const planBytes = readFileSync(join(out, `lab-${VERSION}-plan.json`), "utf8");
    assert.equal(JSON.parse(planBytes).publish, false);
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(join(out, `lab-${VERSION}-plan.json`), "utf8"), planBytes);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("CLI refuses to run without --dry-run and refuses publish flags", () => {
  const missing = spawnSync(process.execPath, ["scripts/lab-release.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /only --dry-run/);
  const publish = spawnSync(process.execPath, ["scripts/lab-release.mjs", "--dry-run", "--publish"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(publish.status, 2);
  assert.match(publish.stderr, /dry-run only/);
});

test("the planner contains no publish or network call", () => {
  const source = readFileSync(resolve(ROOT, "scripts/lab-release.mjs"), "utf8");
  assert.doesNotMatch(source, /npm publish|npm\s+publish|\bfetch\s*\(|https?:\/\//);
});
