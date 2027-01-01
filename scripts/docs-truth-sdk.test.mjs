/**
 * The SDK package is private and has no publishable build, so its README must
 * not advertise an npm install and the main README must not point at an SDK
 * guide that does not exist. Run with: node --test scripts/docs-truth-sdk.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("SDK README does not advertise an npm install for a private package", () => {
  const pkg = JSON.parse(read("packages/sdk/package.json"));
  const readme = read("packages/sdk/README.md");
  if (pkg.private === true) {
    assert.doesNotMatch(readme, /npm i(?:nstall)? @dirgha\/sdk/);
    assert.match(readme, /not published to npm/);
  }
});

test("README SDK links resolve to files that exist", () => {
  const readme = read("README.md");
  const links = [...readme.matchAll(/\[[^\]]*\]\((packages\/sdk[^)]*|docs\/[^)]*sdk[^)]*)\)/gi)].map(
    (match) => match[1],
  );
  for (const link of links) {
    const target = path.join(ROOT, link.split("#")[0]);
    assert.ok(fs.existsSync(target), `README links to a missing SDK file: ${link}`);
  }
  assert.doesNotMatch(readme, /docs\/v2-sdk\.md/);
});
