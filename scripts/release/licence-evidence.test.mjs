/**
 * Tests for the licence evidence ledger and the resolver that fills it.
 * Run: node --test scripts/release/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { REPO_ROOT, analyzeProject, loadEvidence, loadAllowlist, DEFAULT_ALLOWLIST, DEFAULT_EVIDENCE } from "./check-provenance.mjs";
import {
  normalisePypiLicence,
  normaliseRegistryLicence,
  sniffLicenceText,
  evidenceUrlFor,
  resolveComponents,
} from "./resolve-licences.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-provenance.mjs");

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "licence-evidence-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A Cargo workspace whose registry crate has no licence metadata anywhere. */
function writeCargoFixture(root, crateName = "mystery-crate") {
  fs.writeFileSync(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "fixture-crate"\nversion = "0.1.0"\nlicense = "Apache-2.0"\n',
  );
  fs.writeFileSync(
    path.join(root, "Cargo.lock"),
    `version = 4\n\n[[package]]\nname = "fixture-crate"\nversion = "0.1.0"\n\n[[package]]\nname = "${crateName}"\nversion = "9.9.9"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`,
  );
}

function writeEvidence(root, entries) {
  const file = path.join(root, "evidence.json");
  fs.writeFileSync(file, JSON.stringify({ schema: "dirgha-licence-evidence/1", entries }, null, 2));
  return file;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("evidence resolves a component the offline gate cannot classify", (t) => {
  const root = makeRoot(t);
  writeCargoFixture(root);
  const evidence = writeEvidence(root, [
    {
      ecosystem: "cargo",
      name: "mystery-crate",
      version: "9.9.9",
      license: "MIT",
      raw: "MIT OR Apache-2.0",
      evidence: "https://crates.io/api/v1/crates/mystery-crate/9.9.9",
      retrieved: "2026-12-20",
    },
  ]);

  const result = run(["--root", root, "--evidence", evidence, "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const sbom = JSON.parse(result.stdout);
  const mystery = sbom.components.find((c) => c.name === "mystery-crate");
  const resolvedFrom = mystery.properties.find((p) => p.name === "dirgha:resolvedFrom")?.value;
  assert.match(resolvedFrom, /licence evidence: https:\/\/crates\.io\/api\/v1\/crates\/mystery-crate\/9\.9\.9/);
  assert.equal(mystery.properties.find((p) => p.name === "dirgha:status").value, "permissive");

  // Without the ledger the same tree fails closed again.
  const bare = run(["--root", root, "--no-evidence", "--format", "summary"]);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /FAIL Cargo\.lock: mystery-crate@9\.9\.9/);
});

test("evidence never overrides a licence the lockfile already states", (t) => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
    name: "fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: { "": { name: "fixture", version: "1.0.0" }, "node_modules/copyleft-pkg": { version: "2.0.0", license: "GPL-3.0-only" } },
  }));
  const evidence = writeEvidence(root, [
    {
      ecosystem: "npm",
      name: "copyleft-pkg",
      version: "2.0.0",
      license: "MIT",
      raw: "corrected upstream",
      evidence: "https://registry.npmjs.org/copyleft-pkg/2.0.0",
      retrieved: "2026-12-20",
    },
  ]);

  const result = run(["--root", root, "--evidence", evidence, "--format", "summary"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL package-lock\.json: copyleft-pkg@2\.0\.0 licence="GPL-3\.0-only"/);
});

test("an evidence row without an evidence URL is a problem, not a resolution", (t) => {
  const root = makeRoot(t);
  writeCargoFixture(root);
  const evidence = writeEvidence(root, [
    { ecosystem: "cargo", name: "mystery-crate", version: "9.9.9", license: "MIT", raw: "MIT" },
    { ecosystem: "cargo", name: "other", version: "1.0.0", license: "MIT", evidence: "not-a-url" },
  ]);

  const result = run(["--root", root, "--evidence", evidence, "--format", "summary"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /evidence row 1 \(mystery-crate\): missing evidence URL/);
  assert.match(result.stderr, /evidence row 2 \(other\): evidence must be an http\(s\) URL/);
  assert.match(result.stderr, /FAIL Cargo\.lock: mystery-crate@9\.9\.9/);
});

test("unit: components with no registry lookup are reported unresolved, never invented", async () => {
  const { entries, unresolved } = await resolveComponents(
    [{ ecosystem: "cargo", name: "local-crate", version: "(none)", classification: "unknown", source: "Cargo.lock" }],
    "2026-12-20",
  );
  assert.deepEqual(entries, []);
  assert.equal(unresolved.length, 1);
  assert.match(unresolved[0].reason, /no public registry lookup/);
});

test("unit: Pypi payload preference (expression > free text > classifier)", () => {  assert.deepEqual(
    normalisePypiLicence({ license_expression: "Apache-2.0 AND CNRI-Python", license: "", classifiers: [] }),
    { license: "Apache-2.0 AND CNRI-Python", raw: "Apache-2.0 AND CNRI-Python" },
  );
  // Free text carries a qualifier the classifier drops; it wins.
  const pyinstaller = normalisePypiLicence({
    license: "GPLv2-or-later with a special exception which allows to use PyInstaller to build and distribute non-free programs",
    classifiers: ["License :: OSI Approved :: GNU General Public License v2 (GPLv2)"],
  });
  assert.equal(pyinstaller.license, "GPL-2.0-or-later");
  // Classifier is the last resort.
  assert.equal(
    normalisePypiLicence({ license: "", classifiers: ["License :: OSI Approved :: MIT License"] }).license,
    "MIT",
  );
  // Nothing usable stays empty.
  assert.equal(normalisePypiLicence({ license: "", classifiers: [] }).license, "");
});

test("unit: registry licence normalisation and licence-text sniffing", () => {
  assert.equal(normaliseRegistryLicence("MIT OR Apache-2.0"), "MIT OR Apache-2.0");
  assert.equal(normaliseRegistryLicence("Apache Software License"), "Apache-2.0");
  assert.equal(normaliseRegistryLicence(""), "");
  assert.equal(sniffLicenceText("                                 Apache License\n Version 2.0"), "Apache-2.0");
  assert.equal(sniffLicenceText("Permission is hereby granted, free of charge, to any person"), "MIT");
  assert.equal(sniffLicenceText("Redistribution and use in source and binary forms, with\n3. Neither the name"), "BSD-3-Clause");
  assert.equal(sniffLicenceText("proprietary"), "");
  assert.equal(
    evidenceUrlFor({ ecosystem: "npm", name: "@img/sharp-win32-x64", version: "0.35.5" }),
    "https://registry.npmjs.org/@img/sharp-win32-x64/0.35.5",
  );
  assert.equal(evidenceUrlFor({ ecosystem: "cargo", name: "blake3", version: "(none)" }), null);
});

test("committed ledger and allowlist carry evidence for every entry", () => {
  const ledger = loadEvidence(DEFAULT_EVIDENCE);
  assert.ok(ledger.present, `ledger missing at ${DEFAULT_EVIDENCE}`);
  assert.deepEqual(ledger.problems, []);
  assert.ok(ledger.entries.length > 0);
  for (const entry of ledger.entries) {
    assert.match(entry.evidence, /^https:\/\//, `${entry.name}@${entry.version} needs an https evidence URL`);
    assert.match(entry.retrieved, /^\d{4}-\d{2}-\d{2}$/, `${entry.name}@${entry.version} needs a retrieval date`);
  }

  const allowlist = loadAllowlist(DEFAULT_ALLOWLIST);
  assert.deepEqual(allowlist.problems, []);
  for (const entry of allowlist.entries) {
    assert.match(entry.rationale, /https:\/\//, `allowlist entry ${entry.name} must cite its evidence`);
  }
});

test("the LGPL sharp family is optional and absent from Dirgha's own artifacts", () => {
  // Justifies the allowlist rationale: nothing in our source imports sharp, and
  // the published package cannot contain it.
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.bundleDependencies ?? manifest.bundledDependencies, undefined);
  const direct = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.equal(direct.sharp, undefined, "sharp must not be a direct dependency");

  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "dist", "target", "coverage", "__pycache__"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/(?:from\s*|require\(\s*)["']sharp["']/.test(text)) offenders.push(path.relative(REPO_ROOT, full));
      }
    }
  };
  for (const dir of ["src", "bin", "packages"]) {
    const full = path.join(REPO_ROOT, dir);
    if (fs.existsSync(full)) walk(full);
  }
  assert.deepEqual(offenders, [], `unexpected direct sharp import: ${offenders.join(", ")}`);

  // The desktop dependency graph is permissive-only, so no installer carries libvips.
  const desktop = analyzeProject({ root: REPO_ROOT });
  const desktopRef = desktop.components.filter(
    (component) => component.source === "desktop/package-lock.json" && component.classification !== "permissive",
  );
  assert.deepEqual(desktopRef.map((component) => component.name), []);
});
