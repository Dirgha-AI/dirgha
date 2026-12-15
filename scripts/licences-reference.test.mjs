/**
 * Tests for scripts/licences-reference.mjs — run with:
 *   node --test scripts/licences-reference.test.mjs
 *
 * Fixtures are temp roots holding project dirs (with or without a
 * LICENSE file); the scanner is exercised through its CLI so exit codes
 * are part of what is asserted.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyLicence, evaluateReferenceRows, parseRegister, renderMarkdownSection } from "./licences-reference.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "licences-reference.mjs");
const REPO_ROOT = path.dirname(HERE);

/**
 * Creates a temp reference root. `dirs` maps a relative path to either
 * null (dir with no licence file) or a licence file name to create.
 */
function makeRoot(t, dirs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "licences-reference-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, licenceFile] of Object.entries(dirs)) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    if (licenceFile !== null) {
      fs.writeFileSync(path.join(root, rel, licenceFile), "fixture licence text\n");
    }
  }
  return root;
}

function writeRegister(t, root, rows) {
  const register = path.join(root, "register.json");
  fs.writeFileSync(register, JSON.stringify(rows, null, 2));
  return register;
}

function runScanner(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("a fixture register with valid rows passes", (t) => {
  const root = makeRoot(t, {
    alpha: "LICENSE",
    beta: "LICENSE.md",
    gamma: null, // licence "none": absence of a licence file is the finding
  });
  const register = writeRegister(t, root, [
    { project: "alpha", path: "alpha", licence: "MIT", verdict: "permissive" },
    { project: "beta", path: "beta", licence: "MPL-2.0", verdict: "weak-copyleft" },
    { project: "gamma", path: "gamma", licence: "none", verdict: "do-not-copy" },
  ]);

  const result = runScanner("--register", register, "--root", root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /licences-reference ok: 3 reference row\(s\)/);
});

test("a verdict that contradicts the licence fails", (t) => {
  const root = makeRoot(t, { delta: "LICENSE" });
  const register = writeRegister(t, root, [
    { project: "delta", path: "delta", licence: "GPL-3.0-only", verdict: "permissive" },
  ]);

  const result = runScanner("--register", register, "--root", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /delta: verdict "permissive" contradicts licence "GPL-3\.0-only"/);
});

test("an unknown licence fails", (t) => {
  const root = makeRoot(t, { epsilon: "LICENSE" });
  const register = writeRegister(t, root, [
    { project: "epsilon", path: "epsilon", licence: "MadeUp-Licence-1.0", verdict: "permissive" },
  ]);

  const result = runScanner("--register", register, "--root", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /epsilon: unrecognised licence "MadeUp-Licence-1\.0"/);
});

test("a missing path fails", (t) => {
  const root = makeRoot(t, {});
  const register = writeRegister(t, root, [
    { project: "zeta", path: "zeta", licence: "MIT", verdict: "permissive" },
  ]);

  const result = runScanner("--register", register, "--root", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /zeta: path does not exist: zeta/);
});

test("a missing LICENSE file fails, and a licence file contradicts a \"none\" row", (t) => {
  const root = makeRoot(t, { eta: null, theta: "LICENSE" });
  const register = writeRegister(t, root, [
    { project: "eta", path: "eta", licence: "MIT", verdict: "permissive" },
    { project: "theta", path: "theta", licence: "none", verdict: "do-not-copy" },
  ]);

  const result = runScanner("--register", register, "--root", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /eta: missing LICENSE file in eta/);
  assert.match(result.stderr, /theta: register records licence "none" but a licence file is present/);
});

test("placeholder rows skip filesystem checks but are reported, and licence checks still apply", (t) => {
  const root = makeRoot(t, {});
  const register = writeRegister(t, root, [
    { project: "iota", path: "iota", licence: "none", verdict: "do-not-copy", placeholder: true },
  ]);

  const ok = runScanner("--register", register, "--root", root);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /UNVERIFIED: iota \(iota\)/);
  assert.match(ok.stdout, /1 placeholder row\(s\) unverified: iota/);

  const badRegister = writeRegister(t, root, [
    { project: "kappa", path: "kappa", licence: "GPL-3.0-only", verdict: "permissive", placeholder: true },
  ]);
  const bad = runScanner("--register", badRegister, "--root", root);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /kappa: verdict "permissive" contradicts licence "GPL-3\.0-only"/);
});

test("--markdown prints a reference section without the npm table header", (t) => {
  const root = makeRoot(t, { alpha: "LICENSE" });
  const register = writeRegister(t, root, [
    { project: "alpha", path: "alpha", licence: "MIT", verdict: "permissive" },
    { project: "unverified", path: "unverified", licence: "none", verdict: "do-not-copy", placeholder: true },
  ]);

  const result = runScanner("--register", register, "--root", root, "--markdown");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^## Reference projects$/m);
  assert.match(result.stdout, /\| Project \| Path \| Licence \| Verdict \|/);
  assert.match(result.stdout, /\| alpha \| alpha \| MIT \| permissive \|/);
  assert.match(result.stdout, /\| unverified \| unverified \*\(placeholder — unverified\)\* \| none \| do-not-copy \|/);
  assert.doesNotMatch(result.stdout, /\| Name \| Version \|/);
});

test("the committed register passes licence checks on this host", () => {
  const result = runScanner();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /licences-reference ok: 2 reference row\(s\)/);
  assert.match(result.stderr, /UNVERIFIED: AI-Scientist-v2/);
  assert.match(result.stderr, /UNVERIFIED: openform/);
});

test("unit: classify, parse errors, duplicates, and markdown escaping", (t) => {
  assert.deepEqual(classifyLicence("GPL-3.0-only").kinds, ["copyleft"]);
  assert.deepEqual(classifyLicence("(MIT OR Apache-2.0)").kinds, ["permissive"]);
  assert.equal(classifyLicence("AI Scientist Source Code License v1.0").kinds[0], "restricted");
  assert.equal(classifyLicence("Nope-9.9").recognised, false);
  assert.throws(() => parseRegister("{not json"), /not valid JSON/);
  assert.throws(() => parseRegister("{}"), /must be a JSON array/);

  const root = makeRoot(t, { alpha: "LICENSE" });
  const { problems } = evaluateReferenceRows(
    [
      { project: "alpha", path: "alpha", licence: "MIT", verdict: "permissive" },
      { project: "alpha", path: "alpha", licence: "MIT", verdict: "permissive" },
      { project: "broken", path: "alpha", licence: "MIT" },
    ],
    { rootDir: root },
  );
  assert.ok(problems.some((p) => /duplicate project/.test(p)), problems.join("; "));
  assert.ok(problems.some((p) => /broken: missing or empty "verdict"/.test(p)), problems.join("; "));

  const section = renderMarkdownSection([
    { project: "a|b", path: "x", licence: "MIT", verdict: "permissive" },
  ]);
  assert.match(section, /\| a\\\|b \| x \| MIT \| permissive \|/);

  // The committed register file is real JSON with the four spec'd fields.
  const committed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "licences-reference.json"), "utf8"));
  assert.ok(Array.isArray(committed) && committed.length >= 2);
  for (const row of committed) {
    for (const field of ["project", "path", "licence", "verdict"]) {
      assert.equal(typeof row[field], "string", `${row.project} missing ${field}`);
    }
  }
});
