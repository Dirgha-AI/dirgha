/**
 * Tests for scripts/docs-truth.mjs — run with:
 *   node --test scripts/docs-truth.test.mjs
 *
 * Fixtures are temp repositories with a package.json and a handful of
 * markdown files; the CLI is exercised too so exit codes are asserted.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs, checkDocument, maskCodeFences, parseMarkers } from "./docs-truth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "docs-truth.mjs");

function makeRepo(t, files, { version = "1.2.3", allowlist } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-truth-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version }));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  if (allowlist) {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "claims-allowlist.json"), JSON.stringify(allowlist));
  }
  return root;
}

function runCli(root, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "--today", "2026-12-19", ...extra], {
    encoding: "utf8",
  });
}

function kinds(result) {
  return result.findings.map((finding) => `${finding.kind}@${finding.file}:${finding.line}`);
}

test("a clean fixture passes and the CLI exits 0", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "# Fixture",
      "",
      "Dirgha 1.2.3 is current. <!-- claim: version=1.2.3 -->",
      "See [the guide](docs/guide.md).",
      "",
      "Voice input is supported. <!-- evidence: src/voice.test.ts -->",
    ].join("\n"),
    "docs/guide.md": "# Guide\n",
    "src/voice.test.ts": "test('voice', () => {});\n",
  });
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(result.findings, []);
  assert.equal(result.allowed.length, 0);
  const cli = runCli(root);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /0 unsupported claim/);
});

test("planted bad claims fail: wrong version, dead link, unsupported qualitative claim", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "# Fixture",
      "",
      "Dirgha 9.9.9 is current.",
      "See [the missing guide](docs/missing.md).",
      "",
      "Shipping is production-ready.",
    ].join("\n"),
  });
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result).sort(), [
    "link@README.md:4",
    "qualitative@README.md:6",
    "version@README.md:3",
  ]);
  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /mentions Dirgha 9\.9\.9/);
  assert.match(cli.stdout, /link target does not exist/);
  assert.match(cli.stdout, /production-ready/);
});

test("claim markers are checked: version, tag, file", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "<!-- claim: version=1.2.3 -->",
      "<!-- claim: file=docs/guide.md -->",
      "<!-- claim: tag=v1.2.3 -->",
    ].join("\n"),
    "docs/guide.md": "# Guide\n",
  });
  const noGit = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(noGit), ["tag-unverified@README.md:3"]);

  const tagged = checkDocument({
    root,
    file: "README.md",
    text: "<!-- claim: tag=v1.2.3 -->\nLatest tag v9.9.9\n",
    version: "1.2.3",
    tags: new Set(["v1.2.3"]),
  });
  assert.deepEqual(tagged.map((finding) => finding.kind), ["tag"]);

  const bad = makeRepo(t, {
    "README.md": [
      "<!-- claim: version=0.0.1 -->",
      "<!-- claim: file=docs/nope.md -->",
      "<!-- claim: colour=blue -->",
    ].join("\n"),
  });
  const result = checkDocs({ root: bad, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result), [
    "version@README.md:1",
    "file-missing@README.md:2",
    "marker-unknown@README.md:3",
  ]);
});

test("allowlist suppresses a claim, reports stale and expired entries", (t) => {
  const root = makeRepo(
    t,
    { "README.md": "Shipping is production-ready.\nExperimental module is supported.\n" },
    {
      allowlist: [
        { file: "README.md", contains: "production-ready", reason: "forward-looking", expires: "2027-01-01" },
        { file: "README.md", contains: "Experimental module", reason: "scope", expires: "2026-01-01" },
        { file: "README.md", contains: "text that is gone", reason: "stale" },
      ],
    },
  );
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result), ["qualitative@README.md:2", "allowlist-stale@README.md:0"]);
  assert.match(result.findings[0].message, /expired 2026-01-01/);
  assert.equal(result.allowed.length, 1);
});

test("allowlist never suppresses a version, tag, link or marker finding", (t) => {
  const root = makeRepo(
    t,
    {
      "README.md": [
        "Shipping is production-ready. <!-- claim: version=0.0.1 -->",
        "See [the missing guide](docs/missing.md).",
      ].join("\n"),
    },
    {
      allowlist: [
        { file: "README.md", contains: "production-ready", reason: "forward-looking" },
        { file: "README.md", contains: "missing guide", reason: "would hide a dead link" },
      ],
    },
  );
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result), [
    "version@README.md:1",
    "link@README.md:2",
    "allowlist-stale@README.md:0",
  ]);
  assert.equal(result.allowed.length, 1);
});

test("an allowlist entry that only matches a non-qualitative finding is stale", (t) => {
  const root = makeRepo(
    t,
    { "README.md": "<!-- claim: version=0.0.1 -->\n" },
    { allowlist: [{ file: "README.md", contains: "claim: version", reason: "cannot hide a version" }] },
  );
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result), ["version@README.md:1", "allowlist-stale@README.md:0"]);
  assert.equal(result.allowed.length, 0);
});

test("fenced code blocks are not claims", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "# Fixture",
      "```md",
      "Dirgha 9.9.9 and [a dead link](nowhere.md) are examples, not claims.",
      "```",
      "Done.",
    ].join("\n"),
  });
  const result = checkDocs({ root, today: "2026-12-19", useGit: false });
  assert.deepEqual(result.findings, []);
});

test("CHANGELOG head release must match package.json", (t) => {
  const good = makeRepo(t, { "CHANGELOG.md": "# Changelog\n\n## [1.2.3] - 2026-12-19\n" });
  assert.deepEqual(checkDocs({ root: good, today: "2026-12-19", useGit: false }).findings, []);
  const bad = makeRepo(t, { "CHANGELOG.md": "# Changelog\n\n## [1.2.2] - 2026-12-18\n" });
  const result = checkDocs({ root: bad, today: "2026-12-19", useGit: false });
  assert.deepEqual(kinds(result), ["version@CHANGELOG.md:1"]);
});

test("helpers: markers and code fences keep line numbers", () => {
  const text = "one\n<!-- claim: version=1.0.0 file=docs/x.md -->\n<!-- evidence: a.test.ts, b.md -->";
  assert.deepEqual(parseMarkers(text), [
    { kind: "claim", type: "version", value: "1.0.0", line: 2 },
    { kind: "claim", type: "file", value: "docs/x.md", line: 2 },
    { kind: "evidence", value: "a.test.ts", line: 3 },
    { kind: "evidence", value: "b.md", line: 3 },
  ]);
  assert.equal(maskCodeFences("a\n```\nb\n```\nc"), "a\n\n\n\nc");
});
