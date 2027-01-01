/**
 * Pins the integration-gateway package suite into the enforced pre-merge gate.
 *
 * The package's payment/approval/replay/identity tests (packages/integrations)
 * had no CI execution path before this guard: no workflow invoked its `test`
 * script and the auto-merge guard did not require a check for them. This test
 * fails if the ci-fast job, its command, the required-check entry or the
 * package's test script disappears. Text-based on purpose: no YAML dependency,
 * node builtins only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (relativePath) => readFileSync(resolve(ROOT, relativePath), "utf8");

function jobBlock(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^  ${name}:\\s*$`).test(line));
  if (start === -1) return "";
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

test("ci-fast runs the integration gateway suite on every pull request", () => {
  const workflow = read(".github/workflows/ci-fast.yml");
  assert.match(workflow, /^on:\s*\n\s*pull_request:/m, "ci-fast must be the pull_request gate");
  const block = jobBlock(workflow, "integrations");
  assert.notEqual(block, "", "ci-fast.yml has no integrations job");
  assert.match(block, /npm --prefix packages\/integrations test/, "integrations job must run the package test script");
  assert.match(block, /node-version:\s*24\b/, "integrations job must run on Node 24");
  assert.doesNotMatch(block, /continue-on-error|if:\s*false/, "integrations job must not be optional");
});

test("the auto-merge guard requires the integrations check", () => {
  const guard = read("scripts/auto-merge-guard.mjs");
  const match = /const REQUIRED_CHECKS = \[([^\]]*)\]/.exec(guard);
  assert.ok(match, "REQUIRED_CHECKS not found in scripts/auto-merge-guard.mjs");
  assert.ok(match[1].includes('"integrations"'), "integrations is missing from REQUIRED_CHECKS");
});

test("the integrations package still exposes the suite the gate runs", () => {
  const pkg = JSON.parse(read("packages/integrations/package.json"));
  assert.equal(pkg.scripts.test, 'node --test "test/**/*.test.mjs"');
});
