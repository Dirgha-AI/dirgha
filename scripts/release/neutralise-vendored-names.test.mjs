/**
 * Tests for scripts/release/neutralise-vendored-names.mjs.
 * Run: node --test scripts/release/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  neutralisePythonSource,
  neutraliseText,
  neutraliseTree,
  verifyAttribution,
  verifyRepoAttribution,
} from "./neutralise-vendored-names.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "neutralise-vendored-names.mjs");

const TERMS = ["Cursor", "Claude Code", "Codex"];
const MIT_LICENSE = `MIT License\n\nCopyright (c) 2025 Data Intelligence Lab\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software")...\n`;
const PROVENANCE = JSON.stringify(
  { source: "https://example.com/upstream", commit: "abc123", version: "1.0.0", license: "MIT" },
  null,
  2,
);

function makeTree(t, files, { srcName = "upstream" } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "neutralise-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const src = path.join(base, srcName);
  const out = path.join(base, "out");
  // Every fixture models a vendored MIT tree, so it carries the licence and
  // provenance records the neutraliser must preserve.
  const all = { LICENSE: MIT_LICENSE, "PROVENANCE.json": PROVENANCE, ...files };
  for (const [rel, content] of Object.entries(all)) {
    const abs = path.join(src, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return { base, src, out };
}

function readTree(root) {
  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files[path.relative(root, abs).split(path.sep).join("/")] = fs.readFileSync(abs, "utf8");
    }
  };
  walk(root);
  return files;
}

function writeDenylist(root, terms) {
  const file = path.join(root, "deny.txt");
  fs.writeFileSync(file, `# internal test denylist\n\n${terms.join("\n")}\n`);
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("rewrites a denylist name inside a source comment", () => {
  const src = "def run():\n    # delegates subtasks to the Claude Code CLI\n    return 1\n";
  const { text, changed } = neutralisePythonSource(src, TERMS);
  assert.equal(changed, true);
  assert.ok(!text.includes("Claude Code"), "comment name should be neutralised");
  assert.ok(text.includes("reference agent CLI"), text);
  assert.ok(text.includes("def run():\n"), "code is preserved");
  assert.ok(text.includes("return 1"), "code is preserved");
});

test("rewrites a denylist name inside a Python docstring", () => {
  const src = '"""Rendering model (Claude Code semantics)."""\n\ndef f():\n    pass\n';
  const { text } = neutralisePythonSource(src, TERMS);
  assert.ok(!text.includes("Claude Code"));
  assert.ok(text.includes("reference agent semantics"));
});

test("leaves code identifiers and single-token string literals untouched", () => {
  const src = [
    "import sqlite3",
    "",
    'ENGINE = "Codex"',
    'BACKENDS = ["native", "codex", "claude-code"]',
    "",
    "def read(conn) -> sqlite3.Cursor:",
    "    # this comment names no product",
    "    return conn.cursor()",
    "",
  ].join("\n");
  const { text, changed } = neutralisePythonSource(src, TERMS);
  assert.equal(changed, false, "no prose to rewrite, so nothing should change");
  // Identifiers / type annotations survive byte-for-byte.
  assert.ok(text.includes('ENGINE = "Codex"'), "single-token string literal is untouched");
  assert.ok(text.includes('["native", "codex", "claude-code"]'), "enum-ish string list is untouched");
  assert.ok(text.includes("sqlite3.Cursor"), "type annotation identifier is untouched");
});

test("preserves copyright/licence headers verbatim while neutralising other comments", () => {
  const src = [
    "# MIT License",
    "#",
    "# Copyright (c) 2025 Data Intelligence Lab",
    "# Permission is hereby granted, free of charge, to any person obtaining a copy",
    "",
    "def f():",
    "    # subs in the Codex CLI",
    "    return 1",
    "",
  ].join("\n");
  const { text } = neutralisePythonSource(src, TERMS);
  assert.ok(text.includes("# Copyright (c) 2025 Data Intelligence Lab"), "copyright header preserved");
  assert.ok(text.includes("# Permission is hereby granted"), "MIT header preserved");
  assert.ok(!text.includes("Codex CLI"), "non-header comment neutralised");
  assert.ok(text.includes("reference agent CLI"), text);
});

test("copies the upstream MIT notice byte-for-byte and records it", (t) => {
  const { src, out } = makeTree(t, { "cli/app.py": "# uses Codex\n" });
  const report = neutraliseTree({ src, outRoot: out });
  assert.equal(report.ok, true, JSON.stringify(report.shippingHits));
  assert.equal(report.licenceFiles, 1);
  const outLicense = fs.readFileSync(path.join(out, "upstream", "LICENSE"), "utf8");
  assert.equal(outLicense, MIT_LICENSE, "MIT notice preserved verbatim");

  const attr = verifyAttribution({ src, outRoot: out, report });
  assert.equal(attr.ok, true, attr.problems.join("; "));
});

test("is idempotent: a second pass makes no further edits", (t) => {
  const { src, out } = makeTree(t, {
    "core/config.py": '"""Layered like Codex / Claude Code."""\n# cf. Codex\nDEEPCODE = "x"\n',
    "core/skills/SKILL.md": "This is described for Codex and Claude Code users.\n",
  });
  const first = neutraliseTree({ src, outRoot: out });
  assert.equal(first.ok, true, JSON.stringify(first.shippingHits));
  assert.ok(first.filesChanged >= 2);

  // Re-neutralising already-neutralised output is a no-op and byte-identical.
  const before = readTree(path.join(out, "upstream"));
  const second = neutraliseTree({ src: path.join(out, "upstream"), outRoot: path.join(out, "again") });
  assert.equal(second.ok, true);
  const after = readTree(path.join(out, "again", "upstream"));
  assert.deepEqual(after, before, "second pass is byte-identical to the first");
  assert.equal(second.filesChanged, 0, "already-neutralised output is not spliced again");

  // Pure functions are idempotent too.
  const py = '"""Codex analogue."""\n';
  assert.equal(neutralisePythonSource(py, TERMS).text, py.replace("Codex", "reference agent"));
  assert.equal(neutralisePythonSource(neutralisePythonSource(py, TERMS).text.replace("analogue", "analogue"), TERMS).text, neutralisePythonSource(py, TERMS).text);
});

test("fails (exit non-zero) when a denylisted name still ships", (t) => {
  // A bare single-token string is code-shaped, so the neutraliser refuses to
  // alter it (never touch behaviour strings) and the gate then reports it.
  const { src, out, base } = makeTree(t, { "cli/app.py": 'PROMPT = "Codex"\n' });
  const deny = writeDenylist(base, TERMS);

  const report = neutraliseTree({ src, outRoot: out, denylistPath: deny });
  assert.equal(report.ok, false);
  assert.equal(report.shippingHits.length, 1);
  assert.equal(report.shippingHits[0].term, "Codex");

  const cli = runCli(["--src", src, "--out", path.join(out, "cli"), "--denylist", deny]);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /Codex/);
  assert.match(cli.stderr, /FAILED/);
});

test("CLI exits 0 on a clean, fully-neutralised tree", (t) => {
  const { src, out, base } = makeTree(t, {
    "cli/app.py": '"""The Codex / Claude Code analogue."""\n',
    "core/skills/SKILL.md": "Skill authoring for Claude Code users.\n",
  });
  const deny = writeDenylist(base, TERMS);
  const cli = runCli(["--src", src, "--out", out, "--denylist", deny]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /0 denylisted names remain/);
});

test("does not mutate the vendored source in place", (t) => {
  const { src, out } = makeTree(t, { "cli/app.py": "# Codex\n" });
  const original = fs.readFileSync(path.join(src, "cli", "app.py"), "utf8");
  neutraliseTree({ src, outRoot: out });
  assert.equal(fs.readFileSync(path.join(src, "cli", "app.py"), "utf8"), original, "source untouched");
});

test("neutraliseText is deterministic and handles multi-word terms first", () => {
  const once = neutraliseText("Powered by GitHub Copilot and Copilot.", ["Copilot", "GitHub Copilot"]);
  const twice = neutraliseText("Powered by GitHub Copilot and Copilot.", ["Copilot", "GitHub Copilot"]);
  assert.equal(once, twice);
  assert.equal(once, "Powered by reference agent and reference agent.");
});

test("repo attribution surfaces still cite the upstream project", () => {
  const result = verifyRepoAttribution();
  assert.equal(result.ok, true, result.problems.join("; "));
  // The upstream pin and MIT licence remain in the legal surface.
  const notices = fs.readFileSync(path.join(HERE, "..", "..", "THIRD_PARTY_NOTICES.md"), "utf8");
  assert.match(notices, /HKUDS\/DeepCode/);
  assert.match(notices, /MIT License/);
});