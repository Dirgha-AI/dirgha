#!/usr/bin/env node
/** Offline tests for scripts/soc2-evidence-bundle.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(REPO_ROOT, "scripts/soc2-evidence-bundle.mjs");

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function makeFixture(t, { missing = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-soc2-bundle-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "repo");
  const outDir = join(root, "out");
  mkdirSync(join(dir, "evidence"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fixture", version: "0.0.1" })}\n`);
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
  writeFileSync(join(dir, "evidence/a.txt"), "alpha\n");
  writeFileSync(join(dir, "evidence/b.txt"), "beta\n");
  const controls = {
    schema: "dirgha.soc2-control-map/v1",
    as_of: "2026-12-27",
    controls: [
      {
        id: "CC1.1-01",
        criterion: "CC1.1",
        category: "Control Environment",
        control: "Fixture control with evidence.",
        evidence: ["evidence/a.txt", "evidence/b.txt"],
        commands: [],
        status: "evidence-present",
        owner: "founder",
      },
      {
        id: "CC2.1-01",
        criterion: "CC2.1",
        category: "Communication",
        control: "Fixture control with a command.",
        evidence: missing ? ["evidence/a.txt", "evidence/missing.txt"] : ["evidence/b.txt"],
        commands: ["node -e \"console.log('fixture command ok')\""],
        status: "partial",
        owner: "engineering",
        gap: "Fixture gap.",
      },
    ],
  };
  const controlsPath = join(root, "controls.json");
  writeFileSync(controlsPath, `${JSON.stringify(controls, null, 2)}\n`);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Dirgha Test"]);
  git(dir, ["config", "user.email", "test@dirgha.invalid"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "fixture"]);
  return { dir, outDir, controlsPath };
}

function runBundle(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("builds a deterministic evidence bundle with a sha256 sidecar", (t) => {
  const { dir, outDir, controlsPath } = makeFixture(t);
  const out1 = join(outDir, "out1.zip");
  const out2 = join(outDir, "out2.zip");
  const first = runBundle(["--repo", dir, "--controls", controlsPath, "--out", out1]);
  assert.equal(first.status, 0, first.stderr);
  const second = runBundle(["--repo", dir, "--controls", controlsPath, "--out", out2]);
  assert.equal(second.status, 0, second.stderr);
  const zip1 = readFileSync(out1);
  const zip2 = readFileSync(out2);
  assert.ok(zip1.equals(zip2), "two builds at the same HEAD must be byte-identical");
  const sha = createHash("sha256").update(zip1).digest("hex");
  assert.equal(readFileSync(`${out1}.sha256`, "utf8"), `${sha}  out1.zip\n`);
  const summary = JSON.parse(first.stdout);
  assert.equal(summary.sha256, sha);
  assert.equal(summary.controls, 2);
  assert.deepEqual(summary.status_counts, { "evidence-present": 1, partial: 1, gap: 0 });
  assert.equal(summary.files_hashed, 2);
  assert.deepEqual(summary.missing_paths, []);
  assert.equal(summary.commands[0].exit_code, null);
  // Entry names are stored in the zip headers.
  for (const name of ["README.txt", "manifest.json", "evidence/evidence/a.txt", "commands/CMD-01.json"]) {
    assert.ok(zip1.includes(Buffer.from(name, "utf8")), `zip must contain ${name}`);
  }
});

test("runs evidence commands with --with-tests and records exit codes", (t) => {
  const { dir, outDir, controlsPath } = makeFixture(t);
  const out = join(outDir, "with-tests.zip");
  const result = runBundle(["--repo", dir, "--controls", controlsPath, "--out", out, "--with-tests"]);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.commands.length, 1);
  assert.equal(summary.commands[0].exit_code, 0);
  assert.match(summary.commands[0].summary, /fixture command ok/);
});

test("a missing evidence path fails the bundle closed and is recorded", (t) => {
  const { dir, outDir, controlsPath } = makeFixture(t, { missing: true });
  const result = runBundle(["--repo", dir, "--controls", controlsPath, "--out", join(outDir, "missing.zip")]);
  assert.equal(result.status, 1);
  const summary = JSON.parse(result.stdout);
  assert.deepEqual(summary.missing_paths, ["evidence/missing.txt"]);
});

test("refuses a dirty worktree unless --allow-dirty is passed", (t) => {
  const { dir, outDir, controlsPath } = makeFixture(t);
  writeFileSync(join(dir, "evidence/a.txt"), "changed\n");
  const refused = runBundle(["--repo", dir, "--controls", controlsPath, "--out", join(outDir, "dirty.zip")]);
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /dirty worktree/);
  const allowed = runBundle([
    "--repo",
    dir,
    "--controls",
    controlsPath,
    "--out",
    join(outDir, "dirty.zip"),
    "--allow-dirty",
  ]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).dirty, true);
});

test("rejects an unexpected control map schema", (t) => {
  const { dir, outDir, controlsPath } = makeFixture(t);
  writeFileSync(controlsPath, JSON.stringify({ schema: "wrong/v1", controls: [] }));
  const result = runBundle(["--repo", dir, "--controls", controlsPath, "--out", join(outDir, "bad.zip")]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unexpected control map schema/);
});
