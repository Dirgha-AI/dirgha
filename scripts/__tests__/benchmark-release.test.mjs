/**
 * Tests for scripts/benchmark-release.mjs — run with:
 *   node --test scripts/__tests__/benchmark-release.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildReport,
  checkImmutability,
  checkRelease,
  loadFreezePatterns,
  validateCitableSet,
  validateTag,
  writeRelease,
} from "../benchmark-release.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "benchmark-release.mjs");

function citableSet() {
  return {
    schema: "dirgha.citable-set/1",
    updated_at: "2026-12-28",
    commit: "abc1234",
    rows: [
      {
        id: "C058",
        figure: "15.7% TPR / 9.4% FPR",
        corpus: "OWASP Python 0.1",
        configuration: "pinned semgrep-rules@a5ad171, opt-in, never bundled",
        command: "arniko bench owasp --lang python",
        date: "2026-12-28",
        engine: "0.3.0",
        record: "arniko/docs/benchmarks.md",
      },
    ],
    real_repo: { precision: "14.8% (20 TP / 136 alerts; Wilson 95% CI 9.8-21.8%; 32 repos)" },
    toolchain: { node: "22", arniko: "0.3.0" },
  };
}

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-release-"));
  for (const rel of ["scripts/docs-freeze-gate.mjs", "config/docs-freeze.json", "release-manifest.json", "README.md", "llms.txt", "docs/MODULES.md"]) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), target);
  }
  return root;
}

test("validateTag accepts stable semver and refuses prerelease or malformed tags", () => {
  assert.equal(validateTag("v2.2.9"), null);
  assert.match(validateTag("v2.2.9-rc.1"), /not a stable semver tag/);
  assert.match(validateTag("2.2.9"), /not a stable semver tag/);
  assert.match(validateTag(""), /not a stable semver tag/);
});

test("validateCitableSet rejects retracted figures, competitor names and missing fields", () => {
  const patterns = loadFreezePatterns(ROOT);
  assert.deepEqual(validateCitableSet(citableSet(), patterns), []);
  const retracted = citableSet();
  retracted.rows[0].figure = "93.8% TPR";
  assert.match(validateCitableSet(retracted, patterns).join("\n"), /retracted figure/);
  const rival = citableSet();
  rival.rows[0].configuration = "compared with Semgrep";
  assert.match(validateCitableSet(rival, patterns).join("\n"), /competitor name/);
  const missing = citableSet();
  delete missing.rows[0].corpus;
  assert.match(validateCitableSet(missing, patterns).join("\n"), /missing "corpus"/);
  const wrongSchema = citableSet();
  wrongSchema.schema = "other/1";
  assert.match(validateCitableSet(wrongSchema, patterns).join("\n"), /unexpected schema/);
});

test("buildReport is deterministic and carries the source pin and verification", () => {
  const input = {
    tag: "v2.2.9",
    commit: "deadbeef",
    releasedAt: "2026-12-28T00:00:00Z",
    generatedAt: "2026-12-28",
    citableSet: citableSet(),
    notes: "Summary of user-facing changes.",
    verification: { docs_freeze_gate: "pass", docs_truth: "pass", release_truth: "pass" },
    citablePath: "benchmark/citable-set.json",
    citableRaw: JSON.stringify(citableSet()),
  };
  const first = buildReport(input);
  const second = buildReport(input);
  assert.deepEqual(first, second);
  assert.equal(first.report.schema, "dirgha.benchmark-release/1");
  assert.equal(first.report.version, "2.2.9");
  assert.equal(first.report.markdown_sha256.length, 64);
  assert.match(first.markdown, /Self-attested; not an independent audit\./);
  assert.match(first.markdown, /\| C058 \| 15\.7% TPR \/ 9\.4% FPR \|/);
});

test("immutability refuses a changed existing release file", () => {
  const root = fixtureRoot();
  const { report, markdown } = buildReport({
    tag: "v2.2.9",
    commit: "deadbeef",
    releasedAt: "2026-12-28T00:00:00Z",
    generatedAt: "2026-12-28",
    citableSet: citableSet(),
    notes: "Notes.",
    verification: { docs_freeze_gate: "pass" },
    citablePath: "benchmark/citable-set.json",
    citableRaw: JSON.stringify(citableSet()),
  });
  assert.equal(checkImmutability(root, "v2.2.9", `${JSON.stringify(report, null, 2)}\n`, markdown), null);
  writeRelease(root, report, markdown);
  assert.equal(checkImmutability(root, "v2.2.9", `${JSON.stringify(report, null, 2)}\n`, markdown), null);
  assert.match(checkImmutability(root, "v2.2.9", `${JSON.stringify({ ...report, commit: "other" }, null, 2)}\n`, markdown), /immutable/);
});

test("writeRelease updates index.json and release-manifest.json and checkRelease passes", () => {
  const root = fixtureRoot();
  const { report, markdown } = buildReport({
    tag: "v2.2.9",
    commit: "deadbeef",
    releasedAt: "2026-12-28T00:00:00Z",
    generatedAt: "2026-12-28",
    citableSet: citableSet(),
    notes: "Notes.",
    verification: { docs_freeze_gate: "pass" },
    citablePath: "benchmark/citable-set.json",
    citableRaw: JSON.stringify(citableSet()),
  });
  writeRelease(root, report, markdown);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "release-manifest.json"), "utf8"));
  assert.equal(manifest.stable_tag, "v2.2.9");
  assert.equal(manifest.benchmark_release.tag, "v2.2.9");
  assert.equal(manifest.benchmark_release.markdown, "benchmarks/releases/v2.2.9.md");
  assert.deepEqual(checkRelease(root), []);
  fs.appendFileSync(path.join(root, "benchmarks/releases/v2.2.9.md"), "tampered\n");
  assert.ok(checkRelease(root).some((f) => f.includes("sha256 does not match")));
});

test("CLI dry-run produces deterministic output and refuses bad inputs", () => {
  const root = fixtureRoot();
  const citable = path.join(root, "citable.json");
  fs.writeFileSync(citable, JSON.stringify(citableSet(), null, 2));
  const notes = path.join(root, "notes.md");
  fs.writeFileSync(notes, "Summary of user-facing changes.\n");
  const run = (extra) =>
    spawnSync(process.execPath, [SCRIPT, "--repo-root", root, "--citable-set", citable, "--release-notes", notes, "--today", "2026-12-28", "--commit", "deadbeef", "--released-at", "2026-12-28T00:00:00Z", ...extra], { encoding: "utf8" });

  const ok = run(["--tag", "v2.2.9", "--dry-run"]);
  assert.equal(ok.status, 0, ok.stderr);
  const again = run(["--tag", "v2.2.9", "--dry-run"]);
  assert.equal(ok.stdout, again.stdout);
  assert.match(ok.stdout, /# Dirgha benchmark release v2\.2\.9/);

  const prerelease = run(["--tag", "v2.2.9-rc.1", "--dry-run"]);
  assert.equal(prerelease.status, 1);
  assert.match(prerelease.stderr, /not a stable semver tag/);

  fs.writeFileSync(notes, "   \n");
  const emptyNotes = run(["--tag", "v2.2.9", "--dry-run"]);
  assert.equal(emptyNotes.status, 1);
  assert.match(emptyNotes.stderr, /release notes are empty/);
  fs.writeFileSync(notes, "Summary of user-facing changes.\n");

  const badCitable = citableSet();
  badCitable.rows[0].figure = "93.8% TPR";
  fs.writeFileSync(citable, JSON.stringify(badCitable));
  const retracted = run(["--tag", "v2.2.9", "--dry-run"]);
  assert.equal(retracted.status, 1);
  assert.match(retracted.stderr, /retracted figure/);
  fs.writeFileSync(citable, JSON.stringify(citableSet(), null, 2));

  fs.appendFileSync(path.join(root, "README.md"), "\nThe platform is seamless.\n");
  const gateFail = run(["--tag", "v2.2.9", "--dry-run"]);
  assert.equal(gateFail.status, 1);
  assert.match(gateFail.stderr, /gates failed/);
});
