/** Offline tests for the Lab SDK public d.ts extraction and compile check. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diffSurface } from "../lab-sdk-surface.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("diffSurface reports missing and extra declarations", () => {
  const source = [{ name: "A", value: true, type: false }, { name: "B", value: false, type: true }, { name: "C", value: true, type: true }];
  const declarations = [{ name: "A", value: true, type: false }, { name: "C", value: true, type: true }, { name: "D", value: false, type: true }];
  assert.deepEqual(diffSurface(source, declarations), { missing: ["B"], extra: ["D"] });
});

test("the committed public declarations match the source and compile", () => {
  const out = resolve(ROOT, "sbom/sdk-surface-test");
  const result = spawnSync(
    process.execPath,
    ["scripts/lab-sdk-surface.mjs", "--out", out],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.package, "lab-sdk");
  assert.ok(report.public_exports > 200);
  assert.deepEqual(report.missing_from_declarations, []);
  assert.deepEqual(report.extra_in_declarations, []);
  assert.equal(report.compile.ok, true);
  assert.equal(report.compile.exit_code, 0);
});
