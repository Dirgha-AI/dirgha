/**
 * Tests for scripts/evidence-index.mjs — run with:
 *   node --test scripts/evidence-index.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildEvidenceIndex, renderEvidenceIndex } from "./evidence-index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "evidence-index.mjs");

function makeRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-index-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function runCli(root, args) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "--no-git", ...args], { encoding: "utf8" });
}

const FIXTURE = {
  "docs/feature-alpha.md": "# Alpha\n\nCovers the alpha feature.\n",
  "docs/feature-beta.md": "# Beta\n\nNo test mentions this.\n",
  "docs/adr/0001-record.md": "# Record\n",
  "docs/evidence-index.config.json": JSON.stringify({
    exclude: [{ glob: "docs/adr/**", reason: "decision record" }],
  }),
  "src/feature/__tests__/feature-alpha.test.ts": "test('alpha doc', () => {});\n",
  "src/other/__tests__/unrelated.test.ts": "test('unrelated', () => {});\n",
};

test("maps docs to tests and lists orphans and excluded records", (t) => {
  const root = makeRepo(t, FIXTURE);
  const { entries, testCount } = buildEvidenceIndex({ root, useGit: false });
  assert.equal(testCount, 2);
  const alpha = entries.find((entry) => entry.doc === "docs/feature-alpha.md");
  assert.deepEqual(alpha.tests, ["src/feature/__tests__/feature-alpha.test.ts"]);
  const beta = entries.find((entry) => entry.doc === "docs/feature-beta.md");
  assert.deepEqual(beta.tests, []);
  const adr = entries.find((entry) => entry.doc === "docs/adr/0001-record.md");
  assert.equal(adr.excluded, "decision record");

  const rendered = renderEvidenceIndex({ entries, testCount });
  assert.match(rendered, /Orphans \(feature doc without a test\)/);
  const orphanSection = rendered.split("## Orphans")[1].split("## Excluded records")[0];
  assert.match(orphanSection, /- `docs\/feature-beta.md`/);
  assert.doesNotMatch(orphanSection, /0001-record/);
  assert.match(rendered, /## Excluded records[^]*?- `docs\/adr\/0001-record.md` — decision record/);
});

test("mapping accepts explicit evidence markers and test links", (t) => {
  const root = makeRepo(t, {
    "docs/feature.md": [
      "# Feature",
      "<!-- evidence: src/a/__tests__/explicit.test.ts -->",
      "See [the suite](../src/b/__tests__/linked.test.ts).",
    ].join("\n"),
    "src/a/__tests__/explicit.test.ts": "test('a', () => {});\n",
    "src/b/__tests__/linked.test.ts": "test('b', () => {});\n",
  });
  const { entries } = buildEvidenceIndex({ root, useGit: false });
  assert.deepEqual(entries[0].tests, [
    "src/a/__tests__/explicit.test.ts",
    "src/b/__tests__/linked.test.ts",
  ]);
});

test("Rust integration tests and Python test files count as evidence", (t) => {
  const root = makeRepo(t, {
    "docs/contract.md": [
      "# Contract",
      "<!-- evidence: crates/gate/tests/contract_parity.rs app_server/test_contract.py -->",
    ].join("\n"),
    "crates/gate/tests/contract_parity.rs": "#[test] fn parity() {}\n",
    "app_server/test_contract.py": "def test_contract():\n    pass\n",
  });
  const { entries, testCount } = buildEvidenceIndex({ root, useGit: false });
  assert.equal(testCount, 2);
  assert.deepEqual(entries[0].tests, [
    "app_server/test_contract.py",
    "crates/gate/tests/contract_parity.rs",
  ]);
});

test("generic stems do not over-map (README)", (t) => {
  const root = makeRepo(t, {
    "docs/README.md": "# Docs index\n",
    "src/foo/__tests__/foo.test.ts": "// reads readme.md for instructions\ntest('x', () => {});\n",
  });
  const { entries } = buildEvidenceIndex({ root, useGit: false });
  assert.deepEqual(entries[0].tests, []);
});

test("rendering is deterministic", (t) => {
  const root = makeRepo(t, FIXTURE);
  const first = renderEvidenceIndex(buildEvidenceIndex({ root, useGit: false }));
  const second = renderEvidenceIndex(buildEvidenceIndex({ root, useGit: false }));
  assert.equal(first, second);
});

test("--check fails when the index is missing and passes after --write", (t) => {
  const root = makeRepo(t, FIXTURE);
  const missing = runCli(root, ["--check"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing/);

  const write = runCli(root, ["--write"]);
  assert.equal(write.status, 0, write.stderr);
  const current = runCli(root, ["--check"]);
  assert.equal(current.status, 0, current.stderr);
  assert.match(current.stdout, /is current|ok \(/);
});

test("a new test file without a regenerated index passes with a note", (t) => {
  const root = makeRepo(t, FIXTURE);
  assert.equal(runCli(root, ["--write"]).status, 0);
  fs.writeFileSync(
    path.join(root, "src/other/__tests__/extra.test.ts"),
    "test('extra', () => {});\n",
  );
  const check = runCli(root, ["--check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /lags the tree/);
  assert.match(check.stdout, /ok \(/);
});

test("a new doc with no evidence marker fails the orphan budget", (t) => {
  const root = makeRepo(t, {
    ...FIXTURE,
    "docs/evidence-index.config.json": JSON.stringify({
      exclude: [{ glob: "docs/adr/**", reason: "decision record" }],
      maxOrphans: 0,
    }),
  });
  // Keep the fixture's existing orphan out of the budget so only the new doc trips it.
  fs.writeFileSync(path.join(root, "docs/feature-beta.md"), "# Beta\n\n<!-- evidence: src/feature/__tests__/feature-alpha.test.ts -->\n");
  assert.equal(runCli(root, ["--write"]).status, 0);
  assert.equal(runCli(root, ["--check"]).status, 0);
  fs.writeFileSync(path.join(root, "docs/feature-gamma.md"), "# Gamma\n");
  const check = runCli(root, ["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /orphans exceed the budget of 0/);
});

test("an index entry pointing at a missing doc or test file fails", (t) => {
  const root = makeRepo(t, FIXTURE);
  assert.equal(runCli(root, ["--write"]).status, 0);
  fs.rmSync(path.join(root, "docs/feature-alpha.md"));
  const missingDoc = runCli(root, ["--check"]);
  assert.equal(missingDoc.status, 1);
  assert.match(missingDoc.stderr, /index entry points at a missing doc: docs\/feature-alpha\.md/);

  const root2 = makeRepo(t, FIXTURE);
  assert.equal(runCli(root2, ["--write"]).status, 0);
  fs.rmSync(path.join(root2, "src/feature/__tests__/feature-alpha.test.ts"));
  const missingTest = runCli(root2, ["--check"]);
  assert.equal(missingTest.status, 1);
  assert.match(
    missingTest.stderr,
    /index entry points at a missing test file: docs\/feature-alpha\.md -> src\/feature\/__tests__\/feature-alpha\.test\.ts/,
  );
});

test("broken evidence pointers are reported and fail --check", (t) => {
  const root = makeRepo(t, {
    "docs/feature.md": [
      "# Feature",
      "<!-- evidence: src/gone.test.ts src/not-a-test.ts -->",
    ].join("\n"),
  });
  const { problems } = buildEvidenceIndex({ root, useGit: false });
  assert.deepEqual(problems, [
    { doc: "docs/feature.md", value: "src/gone.test.ts", reason: "test file does not exist" },
    { doc: "docs/feature.md", value: "src/not-a-test.ts", reason: "not a test file path" },
  ]);
  const check = runCli(root, ["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /broken pointer: docs\/feature\.md: src\/gone\.test\.ts/);
});

test("evidence examples inside code fences are not pointers", (t) => {
  const root = makeRepo(t, {
    "docs/feature.md": "# Feature\n\n```md\n<!-- evidence: src/gone.test.ts -->\n```\n",
  });
  const { problems } = buildEvidenceIndex({ root, useGit: false });
  assert.deepEqual(problems, []);
});

test("the orphan budget ratchets the orphan count", (t) => {
  const root = makeRepo(t, {
    "docs/alpha.md": "# Alpha\n",
    "docs/beta.md": "# Beta\n",
    "docs/evidence-index.config.json": JSON.stringify({ maxOrphans: 1 }),
  });
  assert.equal(runCli(root, ["--write"]).status, 0);
  const check = runCli(root, ["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /2 orphans exceed the budget of 1/);
});

test("unknown arguments exit 2", (t) => {
  const root = makeRepo(t, FIXTURE);
  assert.equal(runCli(root, ["--bogus"]).status, 2);
});
