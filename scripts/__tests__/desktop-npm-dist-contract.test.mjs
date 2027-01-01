/**
 * G3: `dirgha desktop` serves the built workbench from the npm package.
 * The package must ship `desktop/dist/` and build it before publishing.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

test("the npm package ships desktop/dist", () => {
  assert.ok(pkg.files.includes("desktop/dist/"), "package.json files must include desktop/dist/");
});

test("build:desktop builds the dist and prepublishOnly runs it", () => {
  assert.match(pkg.scripts["build:desktop"] ?? "", /desktop/);
  assert.match(pkg.scripts.prepublishOnly ?? "", /build:desktop/);
});
