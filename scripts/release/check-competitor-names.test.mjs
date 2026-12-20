/**
 * Tests for scripts/release/check-competitor-names.mjs.
 * Run: node --test scripts/release/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDenylist, scanProject, isNonShipped } from "./check-competitor-names.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-competitor-names.mjs");

function makeRoot(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "names-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function writeDenylist(root, terms) {
  const file = path.join(root, "deny.txt");
  fs.writeFileSync(file, `# internal test denylist\n\n${terms.join("\n")}\n`);
  return file;
}

test("clean fixture passes with exit 0 and reports zero shipped hits", (t) => {
  const root = makeRoot(t, {
    "src/app.ts": "export const greeting = 'hello world';\n",
    "docs/guide.md": "This guide describes the product.\n",
  });
  const deny = writeDenylist(root, ["Zyzzyva Labs", "Quux AI"]);
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /check-competitor-names ok: 0 non-shipped hit\(s\), 0 shipped hits/);
});

test("hit in a shipped path fails with exit 1 and reports file:line", (t) => {
  const root = makeRoot(t, {
    "src/app.ts": "const a = 1;\n// Powered by Zyzzyva Labs\nconst b = 2;\n",
    "desktop/src/panel.tsx": "export const x = 'Quux AI';\n",
  });
  const deny = writeDenylist(root, ["Zyzzyva Labs", "Quux AI"]);
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /src\/app\.ts:2: Zyzzyva Labs \[shipped\]/);
  assert.match(result.stdout, /desktop\/src\/panel\.tsx:1: Quux AI \[shipped\]/);
  assert.match(result.stderr, /FAIL src\/app\.ts:2: denylisted term "Zyzzyva Labs"/);
  assert.match(result.stderr, /check-competitor-names FAILED: 2 hit\(s\) in shipped paths/);

  const json = run(["--root", root, "--denylist", deny, "--json"]);
  assert.equal(json.status, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.failing, 2);
  assert.equal(parsed.hits[0].file, "desktop/src/panel.tsx");
  assert.equal(parsed.hits.find((h) => h.file === "src/app.ts").line, 2);
});

test("matching is whole-word/phrase so ordinary identifiers do not hit", (t) => {
  const root = makeRoot(t, {
    "src/app.ts": "const widget = 1;\nconst reWidget = 2;\nconst WIDGET = 3;\n",
  });
  const deny = writeDenylist(root, ["WidgetCo"]);
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 0, result.stderr);
});

test("a qualified member access (e.g. sqlite3.Cursor) is not a product mention", (t) => {
  // `sqlite3.Cursor` is a stdlib type, not the product; standalone `Cursor`
  // still matches. This keeps `std::io::Cursor`-/`sqlite3.Cursor`-style code
  // symbols from false-failing the gate.
  const root = makeRoot(t, {
    "src/repo.py": "def read() -> sqlite3.Cursor:\n    return conn.cursor()\n",
    "src/ui.ts": "// opens the Cursor IDE\n",
  });
  const deny = writeDenylist(root, ["Cursor"]);
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /src\/ui\.ts:1: Cursor \[shipped\]/);
  assert.doesNotMatch(result.stdout, /src\/repo\.py:1: Cursor/);
});

test("hits in internal/non-shipped paths are reported but do not fail unless --include-internal", (t) => {
  const root = makeRoot(t, {
    "src/clean.ts": "export const ok = true;\n",
    "docs/release/notes.md": "Internal note about Zyzzyva Labs\n",
    "scripts/release/names.denylist.txt": "Zyzzyva Labs\n",
  });
  const deny = path.join(root, "scripts/release/names.denylist.txt");
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /docs\/release\/notes\.md:1: Zyzzyva Labs \[non-shipped\]/);
  assert.doesNotMatch(result.stdout, /names\.denylist\.txt/);
  assert.match(result.stderr, /check-competitor-names ok: 1 non-shipped hit/);

  const strict = run(["--root", root, "--denylist", deny, "--include-internal"]);
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /check-competitor-names FAILED: 1 hit/);
});

test("scans tracked files only inside a git work tree", (t) => {
  const root = makeRoot(t, {
    "src/tracked.ts": "export const clean = true;\n",
    "src/untracked.ts": "// Zyzzyva Labs\n",
  });
  const deny = writeDenylist(root, ["Zyzzyva Labs"]);
  const init = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  if (init.status !== 0) {
    t.skip("git not available");
    return;
  }
  spawnSync("git", ["-C", root, "add", "src/tracked.ts"], { encoding: "utf8" });
  const result = run(["--root", root, "--denylist", deny]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /untracked\.ts/);
});

test("missing denylist fails closed, and the scanner has no hardcoded terms", (t) => {
  const root = makeRoot(t, { "src/app.ts": "Zyzzyva Labs\n" });
  const result = run(["--root", root, "--denylist", path.join(root, "absent.txt")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read denylist/);

  const source = fs.readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(source, /Zyzzyva/);
  // The denylist reader ignores comments and blank lines.
  const deny = writeDenylist(root, ["Alpha Co", "Beta Inc"]);
  assert.deepEqual(loadDenylist(deny), ["Alpha Co", "Beta Inc"]);
  assert.equal(isNonShipped("src/main.ts"), false);
  assert.equal(isNonShipped("scripts/release/names.denylist.txt"), true);
  assert.equal(isNonShipped("docs/release/RELEASE-NOTES.md"), true);
  assert.equal(isNonShipped("src/app.test.ts"), true);

  const scan = scanProject({ root, denylistPath: writeDenylist(root, ["Zyzzyva Labs"]) });
  assert.equal(scan.error, null);
  assert.equal(scan.hits.length, 1);
  assert.equal(scan.hits[0].shipped, true);
});
