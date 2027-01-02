import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mapChecks } from "../ci-local.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const run = (args, env = {}) => execFileSync(process.execPath, ["scripts/ci-local.mjs", ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });

test("changed files map to the checks they owe", () => {
  assert.deepEqual(mapChecks(["src/cli/main.ts"]), ["lint", "typecheck", "unit"]);
  assert.deepEqual(mapChecks(["docs/operations/RUNBOOK.md", "README.md"]), ["docs"]);
  assert.deepEqual(mapChecks(["crates/native-host/src/lib.rs"]), ["rust"]);
  assert.deepEqual(mapChecks(["packages/lab-sim/tests/run.test.ts"]), ["typecheck", "lab"]);
  assert.deepEqual(mapChecks([".github/workflows/ci-fast.yml"]), ["scripts"]);
  assert.deepEqual(mapChecks(["notes/scratch.txt"]), ["lint", "typecheck"]);
});

test("--map --json prints the mapped checks for an explicit file list", () => {
  assert.deepEqual(JSON.parse(run(["--map", "--json", "--files", "crates/lokahi-gate/src/lib.rs,Makefile"])).checks, ["rust"]);
});

test("--status asks gh signoff for the commit's status", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-local-gh-"));
  writeFileSync(join(dir, "gh"), '#!/bin/sh\necho "gh $*"\n', { mode: 0o755 });
  try {
    assert.match(run(["--status", "--commit", "abc123"], { PATH: `${dir}:${process.env.PATH}` }), /signoff status --commit abc123/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the ci-local workflow runs the same mapping and reports the signoff status", () => {
  const workflow = readFileSync(resolve(ROOT, ".github/workflows/ci-local.yml"), "utf8");
  assert.match(workflow, /scripts\/ci-local\.mjs --map/);
  assert.match(workflow, /scripts\/ci-local\.mjs --status --commit/);
});

test("the ci-local workflow has no YAML plain-scalar colon hazard on run lines", () => {
  const workflow = readFileSync(resolve(ROOT, ".github/workflows/ci-local.yml"), "utf8");
  for (const [index, line] of workflow.split(/\r?\n/).entries()) {
    const match = /^\s*run:\s+([^|>"'].*)$/.exec(line);
    if (!match) continue;
    assert.equal(
      /:\s/.test(match[1]),
      false,
      `.github/workflows/ci-local.yml:${index + 1} has an unquoted plain-scalar run line containing ": " — use a YAML block scalar (run: |)`,
    );
  }
});
