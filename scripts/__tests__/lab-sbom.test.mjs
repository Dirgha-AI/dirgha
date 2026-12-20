/** Offline tests for the deterministic Lab SBOM and its copyleft runtime gate. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyLicense, collectRuntimeLicenses } from "../lab-sbom.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("classifies permissive, copyleft and unknown licenses", () => {
  assert.equal(classifyLicense("Apache-2.0"), "permissive");
  assert.equal(classifyLicense("MIT"), "permissive");
  assert.equal(classifyLicense("BSD-3-Clause"), "permissive");
  assert.equal(classifyLicense("GPL-3.0-only"), "copyleft");
  assert.equal(classifyLicense("AGPL-3.0-only"), "copyleft");
  assert.equal(classifyLicense("LGPL-2.1-or-later"), "copyleft");
  assert.equal(classifyLicense("MPL-2.0"), "copyleft");
  assert.equal(classifyLicense("SSPL-1.0"), "copyleft");
  assert.equal(classifyLicense("SEE LICENSE IN LICENSE"), "unknown");
  assert.equal(classifyLicense(""), "unknown");
  assert.equal(classifyLicense(undefined), "unknown");
});

test("OR alternatives are permissive when one alternative is, AND terms are not", () => {
  assert.equal(classifyLicense("MIT OR GPL-3.0-only"), "permissive");
  assert.equal(classifyLicense("(MIT OR Apache-2.0)"), "permissive");
  assert.equal(classifyLicense("MIT AND GPL-3.0-only"), "copyleft");
  assert.equal(classifyLicense("MIT AND LicenseRef-Custom"), "unknown");
});

test("collects runtime dependencies, skips workspace links and flags copyleft", () => {
  const manifests = [
    {
      name: "@dirgha/lab-a",
      dependencies: { "@dirgha/lab-b": "file:../lab-b", leftpad: "^1.0.0" },
      optionalDependencies: { "gpl-thing": "^2.0.0" },
    },
  ];
  const resolved = { leftpad: "MIT", "gpl-thing": "GPL-3.0-only" };
  const entries = collectRuntimeLicenses(manifests, (name) => resolved[name]);
  assert.deepEqual(entries.map((entry) => entry.name), ["gpl-thing", "leftpad"]);
  assert.equal(entries[0].classification, "copyleft");
  assert.equal(entries[1].classification, "permissive");
});

test("missing license information fails closed as unknown", () => {
  const [entry] = collectRuntimeLicenses([{ name: "@dirgha/lab-a", dependencies: { mystery: "1.0.0" } }]);
  assert.equal(entry.classification, "unknown");
  assert.equal(entry.license, "unknown");
});

test("the repository SBOM check passes with 0 copyleft runtime licenses", () => {
  const result = spawnSync(process.execPath, ["scripts/lab-sbom.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SBOM check passed: \d+ components; 0 copyleft runtime licenses \(\d+ external runtime dependencies\)/);
});
