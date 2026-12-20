/**
 * Mobile shell security contract (M1).
 *
 * - No remote `server.url`: the WebView must load the locally bundled console,
 *   not remote content at the app origin.
 * - `allowNavigation` is empty; cleartext is not enabled.
 * - Capacitor packages are pinned to a patched release (>= 7.6.9) for the
 *   GHSA-rvm3-566m-v7fv / CVE-2026-103922 range (7.0.0 - 7.6.8).
 */

import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(here, "..");
const config = JSON.parse(readFileSync(join(mobileRoot, "capacitor.config.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(mobileRoot, "package.json"), "utf8"));

function minVersion(range) {
  const match = /^[\^~]?(\d+)\.(\d+)\.(\d+)/.exec(String(range).trim());
  assert.ok(match, `unparseable semver range: ${range}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(range, [major, minor, patch]) {
  const [a, b, c] = minVersion(range);
  return a > major || (a === major && (b > minor || (b === minor && c >= patch)));
}

test("capacitor config has no remote server.url", () => {
  assert.equal(config.webDir, "www");
  assert.equal(config.server?.url, undefined);
});

test("capacitor config does not allow navigation to remote origins or cleartext", () => {
  const navigation = config.server?.allowNavigation ?? [];
  assert.deepEqual(navigation, []);
  assert.notEqual(config.server?.cleartext, true);
  assert.equal(config.server?.androidScheme, "https");
});

test("capacitor core packages are pinned at or above the patched 7.6.9 release", () => {
  for (const name of [
    "@capacitor/core",
    "@capacitor/android",
    "@capacitor/ios",
    "@capacitor/cli",
  ]) {
    const range = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
    assert.ok(range, `${name} must be declared`);
    assert.ok(
      atLeast(range, [7, 6, 9]),
      `${name} range ${range} must be >= 7.6.9 (GHSA-rvm3-566m-v7fv)`,
    );
  }
});

test("web directory has an entry document", () => {
  assert.equal(existsSync(join(mobileRoot, "www", "index.html")), true);
});

test("sync:web script is wired for local bundling", () => {
  assert.equal(pkg.scripts?.["sync:web"], "node scripts/sync-web.mjs");
  assert.equal(existsSync(join(mobileRoot, "scripts", "sync-web.mjs")), true);
});
