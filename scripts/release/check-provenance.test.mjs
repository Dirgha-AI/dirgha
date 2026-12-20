/**
 * Tests for scripts/release/check-provenance.mjs.
 * Run: node --test scripts/release/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyLicence, loadAllowlist, analyzeProject } from "./check-provenance.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-provenance.mjs");

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provenance-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeNpmLock(root, entries, rel = "package-lock.json") {
  const packages = { "": { name: "fixture", version: "1.0.0", license: "MIT" } };
  entries.forEach((entry, index) => {
    const name = entry.name ?? `pkg-${index}`;
    packages[`node_modules/${name}`] = {
      version: entry.version ?? "1.0.0",
      license: entry.license,
    };
  });
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, packages }, null, 2));
  return file;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function prop(component, name) {
  return component.properties.find((p) => p.name === name)?.value;
}

test("permissive mix passes, emits deterministic CycloneDX-ish SBOM and Markdown table", (t) => {
  const root = makeRoot(t);
  writeNpmLock(root, [
    { name: "mit-pkg", license: "MIT" },
    { name: "apache-pkg", license: "Apache-2.0" },
    { name: "bsd2-pkg", license: "BSD-2-Clause" },
    { name: "bsd3-pkg", license: "BSD-3-Clause" },
    { name: "isc-pkg", license: "ISC" },
    { name: "mpl-pkg", license: "MPL-2.0" },
    { name: "zero-bsd", license: "0BSD" },
    { name: "unlicense-pkg", license: "Unlicense" },
    { name: "dual-pkg", license: "(MIT OR Apache-2.0)" },
  ]);

  const json1 = run(["--root", root, "--format", "json"]);
  assert.equal(json1.status, 0, json1.stderr);
  const sbom = JSON.parse(json1.stdout);
  assert.equal(sbom.bomFormat, "CycloneDX");
  assert.match(sbom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(sbom.components.length, 9);
  for (const component of sbom.components) {
    assert.match(component.purl, /^pkg:npm\//);
    assert.equal(prop(component, "dirgha:classification"), "permissive");
    assert.equal(prop(component, "dirgha:status"), "permissive");
    assert.ok(component.licenses.length > 0);
  }

  const json2 = run(["--root", root, "--format", "json"]);
  assert.equal(json2.stdout, json1.stdout, "SBOM output must be byte-deterministic");
  assert.match(json1.stderr, /check-provenance ok: 9 component/);
  assert.match(json1.stderr, /MISSING lockfile\/manifest \(reported, not fatal\): desktop\/package-lock\.json/);

  const md = run(["--root", root, "--format", "markdown"]);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /\| Source \| Ecosystem \| Component \| Version \| Licence \|/);
  assert.match(md.stdout, /\| package-lock\.json \| npm \| mit-pkg \| 1\.0\.0 \| MIT \| permissive \| permissive \|/);
});

test("reference-only (GPL) licence fails with exit 1 and names the component", (t) => {
  const root = makeRoot(t);
  writeNpmLock(root, [{ name: "gpl-pkg", license: "GPL-3.0-only" }]);

  const result = run(["--root", root, "--format", "json"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL package-lock\.json: gpl-pkg@1\.0\.0 licence="GPL-3\.0-only" classification=reference-only/);
  assert.match(result.stderr, /check-provenance FAILED: 1 blocked component/);
  const sbom = JSON.parse(result.stdout);
  assert.equal(prop(sbom.components[0], "dirgha:classification"), "reference-only");
  assert.equal(prop(sbom.components[0], "dirgha:status"), "blocked");
});

test("unknown or missing licence fails with exit 1", (t) => {
  const root = makeRoot(t);
  writeNpmLock(root, [
    { name: "weird-pkg", license: "Proprietary-Thing-9.9" },
    { name: "missing-pkg", license: undefined },
  ]);

  const result = run(["--root", root, "--format", "json"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL package-lock\.json: missing-pkg@1\.0\.0 licence="\(missing\)" classification=unknown/);
  assert.match(result.stderr, /FAIL package-lock\.json: weird-pkg@1\.0\.0 licence="Proprietary-Thing-9\.9" classification=unknown/);
  const sbom = JSON.parse(result.stdout);
  assert.equal(sbom.components.length, 2);
  assert.ok(sbom.components.every((c) => prop(c, "dirgha:classification") === "unknown"));
});

test("allowlisted reference-only and unknown licences pass only with a rationale", (t) => {
  const root = makeRoot(t);
  writeNpmLock(root, [
    { name: "gpl-pkg", license: "GPL-3.0-only" },
    { name: "weird-pkg", license: "Proprietary-Thing-9.9" },
  ]);
  const allowlist = path.join(root, "allow.json");
  fs.writeFileSync(
    allowlist,
    JSON.stringify([
      { name: "gpl-pkg", version: "1.0.0", license: "GPL-3.0-only", rationale: "test-only fixture, not shipped" },
      { name: "weird-pkg", rationale: "fixture exception approved for this test" },
    ]),
  );

  const ok = run(["--root", root, "--allowlist", allowlist, "--format", "json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const sbom = JSON.parse(ok.stdout);
  const gpl = sbom.components.find((c) => c.name === "gpl-pkg");
  const weird = sbom.components.find((c) => c.name === "weird-pkg");
  assert.equal(prop(gpl, "dirgha:status"), "allowlisted");
  assert.equal(prop(gpl, "dirgha:rationale"), "test-only fixture, not shipped");
  assert.equal(prop(weird, "dirgha:status"), "allowlisted");
  assert.match(ok.stderr, /1 allowlisted|2 allowlisted/);

  // An entry without a rationale is a problem, not an exemption.
  const noRationale = path.join(root, "allow-no-rationale.json");
  fs.writeFileSync(noRationale, JSON.stringify([{ name: "gpl-pkg", rationale: "" }]));
  const bad = run(["--root", root, "--allowlist", noRationale, "--format", "summary"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /allowlist row 1 \(gpl-pkg\): missing "rationale"/);
  assert.match(bad.stderr, /check-provenance FAILED: 1 problem\(s\), 2 blocked component/);

  const loaded = loadAllowlist(allowlist);
  assert.equal(loaded.entries.length, 2);
  assert.equal(loaded.problems.length, 0);
});

test("missing lockfiles are reported without crashing (exit 0 for an empty root)", (t) => {
  const root = makeRoot(t);
  const result = run(["--root", root, "--format", "summary"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /MISSING lockfile\/manifest \(reported, not fatal\): package-lock\.json/);
  assert.match(result.stderr, /MISSING lockfile\/manifest \(reported, not fatal\): desktop\/src-tauri\/Cargo\.lock/);
  assert.match(result.stdout, /provenance: 0 component\(s\)/);
  assert.match(result.stderr, /9 missing lockfile\(s\)/);

  const json = run(["--root", root, "--format", "json"]);
  assert.equal(json.status, 0, json.stderr);
  const sbom = JSON.parse(json.stdout);
  assert.equal(sbom.components.length, 0);
  const missingProp = sbom.metadata.properties.find((p) => p.name === "dirgha:missingLockfiles");
  assert.match(missingProp.value, /desktop\/package-lock\.json/);
});

test("malformed lockfile is reported as a problem, not a crash", (t) => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, "package-lock.json"), "{not json");
  const result = run(["--root", root, "--format", "summary"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PROBLEM: package-lock\.json: invalid JSON/);
  assert.match(result.stderr, /check-provenance FAILED: 1 problem/);
});

test("parses Cargo.lock (local crate) and pyproject.toml metadata offline", (t) => {
  const root = makeRoot(t);
  fs.writeFileSync(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "fixture-crate"\nversion = "0.1.0"\nlicense = "MIT"\n',
  );
  fs.writeFileSync(
    path.join(root, "Cargo.lock"),
    'version = 4\n\n[[package]]\nname = "fixture-crate"\nversion = "0.1.0"\n',
  );
  fs.writeFileSync(
    path.join(root, "pyproject.toml"),
    '[project]\nname = "fixture-py"\nversion = "0.2.0"\nlicense = { text = "Apache-2.0" }\n',
  );

  const result = analyzeProject({ root });
  assert.deepEqual(result.problems, []);
  const cargo = result.components.find((c) => c.ecosystem === "cargo");
  const py = result.components.find((c) => c.ecosystem === "pypi");
  assert.equal(cargo?.license, "MIT");
  assert.equal(cargo?.classification, "permissive");
  assert.equal(py?.license, "Apache-2.0");
  assert.equal(py?.classification, "permissive");
  assert.equal(result.counts.blocked, 0);
});

test("unit: SPDX expression classification and aliases", () => {
  assert.equal(classifyLicence("MIT").category, "permissive");
  assert.equal(classifyLicence("MIT OR Apache").category, "permissive");
  assert.equal(classifyLicence("MIT/Apache-2.0").category, "permissive");
  assert.equal(classifyLicence("(MIT OR Apache-2.0) AND Unicode-3.0").category, "permissive");
  assert.equal(classifyLicence("Apache-2.0 WITH LLVM-exception").category, "permissive");
  assert.equal(classifyLicence("GPL-3.0-only").category, "reference-only");
  assert.equal(classifyLicence("AGPL-3.0-or-later").category, "reference-only");
  assert.equal(classifyLicence("LGPL-2.1-only").category, "reference-only");
  assert.equal(classifyLicence("SSPL-1.0").category, "reference-only");
  assert.equal(classifyLicence("Apache-2.0 AND LGPL-3.0-or-later AND MIT").category, "reference-only");
  assert.equal(classifyLicence("MIT OR GPL-3.0-only").category, "permissive");
  assert.equal(classifyLicence("Weird-Licence-1.0").category, "unknown");
  assert.equal(classifyLicence("").category, "unknown");
  assert.equal(classifyLicence("SEE LICENSE IN LICENSE.txt").category, "unknown");
});
