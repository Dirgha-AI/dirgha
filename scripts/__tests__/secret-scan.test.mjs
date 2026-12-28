import assert from "node:assert/strict";
import test from "node:test";
import { scanDiff } from "../secret-scan.mjs";

// Build the fixture tokens at runtime so the repository diff never contains a
// literal secret-shaped string (the secret-scan job scans added lines).
const fakeClassic = `ghp_${"a".repeat(36)}`;
const fakeClassicTwo = `ghp_${"b".repeat(36)}`;

test("finds secret patterns in added lines and ignores removed lines", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,3 @@",
    `-const old = '${fakeClassic}';`,
    "+const ok = 'hello';",
    `+const token = '${fakeClassicTwo}';`,
  ].join("\n");
  const hits = scanDiff(diff);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].pattern, "github classic token");
  assert.equal(hits[0].file, "src/a.ts");
  assert.equal(hits[0].line, 2);
});

test("returns no hits for a clean diff", () => {
  const diff = [
    "diff --git a/docs/a.md b/docs/a.md",
    "--- a/docs/a.md",
    "+++ b/docs/a.md",
    "@@ -1 +1 @@",
    "+plain documentation line",
  ].join("\n");
  assert.deepEqual(scanDiff(diff), []);
});
