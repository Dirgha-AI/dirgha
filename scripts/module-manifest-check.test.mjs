/**
 * Tests for scripts/module-manifest-check.mjs — run with:
 *   node --test scripts/module-manifest-check.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkModuleManifest } from "./module-manifest-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "module-manifest-check.mjs");

function makeRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "module-manifest-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function runCli(root, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, ...extra], { encoding: "utf8" });
}

test("backed modules pass, gated modules are reported, missing evidence fails", (t) => {
  const root = makeRepo(t, {
    "profiles/modules.json": JSON.stringify([
      { name: "alpha" },
      { name: "beta" },
      { name: "gamma" },
      { name: "delta", gated: true, gatedReason: "artifact not published" },
    ]),
    "docs/alpha.md": "The alpha module.\n",
    "src/alpha/__tests__/alpha.test.ts": "test('alpha', () => {});\n",
    "docs/beta.md": "The beta module has docs only.\n",
    "src/gamma/gamma.test.ts": "test('gamma', () => {});\n",
  });
  const report = checkModuleManifest({ root });
  const byName = Object.fromEntries(report.modules.map((module) => [module.name, module]));
  assert.equal(byName.alpha.ok, true);
  assert.equal(byName.beta.ok, false);
  assert.deepEqual(byName.beta.tests, []);
  assert.equal(byName.gamma.ok, false);
  assert.deepEqual(byName.gamma.docs, []);
  assert.equal(byName.delta.ok, true);
  assert.equal(byName.delta.gated, true);
  assert.equal(byName.delta.gatedReason, "artifact not published");

  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /FAIL {3}beta {2}missing tests/);
  assert.match(cli.stdout, /FAIL {3}gamma {2}missing docs/);
  assert.match(cli.stdout, /gated {2}delta/);
});

test("explicit docs/tests arrays are honoured and a missing path fails", (t) => {
  const root = makeRepo(t, {
    "profiles/modules.json": JSON.stringify([
      { name: "alpha", docs: ["docs/alpha.md", "docs/gone.md"], tests: ["src/alpha.test.ts"] },
    ]),
    "docs/alpha.md": "# Alpha\n",
    "src/alpha.test.ts": "test('a', () => {});\n",
  });
  const report = checkModuleManifest({ root });
  assert.deepEqual(report.modules[0].docs, ["docs/alpha.md"]);
  assert.deepEqual(report.modules[0].tests, ["src/alpha.test.ts"]);
  assert.deepEqual(report.modules[0].problems, ["listed docs path does not exist: docs/gone.md"]);
  assert.equal(report.modules[0].ok, false);
  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /FAIL {3}alpha.*listed docs path does not exist: docs\/gone\.md/);
});

test("a gated module must record why", (t) => {
  const root = makeRepo(t, {
    "profiles/modules.json": JSON.stringify([{ name: "alpha", gated: true }]),
  });
  const report = checkModuleManifest({ root });
  assert.equal(report.modules[0].ok, false);
  assert.deepEqual(report.modules[0].problems, ["gated module without a gatedReason"]);
});

test("duplicate module names are a manifest error", (t) => {
  const root = makeRepo(t, {
    "profiles/modules.json": JSON.stringify([{ name: "alpha" }, { name: "alpha" }]),
  });
  assert.throws(() => checkModuleManifest({ root }), /duplicate module name: alpha/);
  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /duplicate module name: alpha/);
});

test("a clean manifest exits 0 and --json emits the report", (t) => {
  const root = makeRepo(t, {
    "profiles/modules.json": JSON.stringify([{ name: "alpha" }]),
    "docs/alpha.md": "# Alpha\n",
    "src/alpha.test.ts": "test('a', () => {});\n",
  });
  const cli = runCli(root);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  const json = runCli(root, ["--json"]);
  assert.equal(json.status, 0);
  const report = JSON.parse(json.stdout);
  assert.equal(report.modules[0].name, "alpha");
  assert.equal(report.modules[0].docs[0], "docs/alpha.md");
});

test("a broken manifest exits 1, unknown arguments exit 2", (t) => {
  const root = makeRepo(t, { "profiles/modules.json": "{}" });
  const broken = runCli(root);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /expected an array/);
  assert.equal(runCli(root, ["--bogus"]).status, 2);
});
