/**
 * Pins the SDK package suite (`packages/sdk`) into the enforced pre-merge gate.
 *
 * Before this guard no workflow invoked the SDK's `test` or `typecheck`
 * scripts: Authorization placement, cookie+CSRF writes and error mapping were
 * unexercised in CI. This test fails if the ci-fast job, its commands, the
 * required-check entry or the package scripts disappear. Text-based on
 * purpose: no YAML dependency, node builtins only.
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

test("ci-fast runs the SDK suite and typecheck on every pull request", () => {
  const workflow = read(".github/workflows/ci-fast.yml");
  assert.match(workflow, /^on:\s*\n\s*pull_request:/m, "ci-fast must be the pull_request gate");
  const block = jobBlock(workflow, "sdk");
  assert.notEqual(block, "", "ci-fast.yml has no sdk job");
  assert.match(block, /npm ci [^\n]*--prefix packages\/sdk/, "sdk job must install the package from its own lockfile");
  assert.match(block, /npm --prefix packages\/sdk test/, "sdk job must run the package test script");
  assert.match(block, /npm --prefix packages\/sdk run typecheck/, "sdk job must run the package typecheck");
  assert.match(block, /node-version:\s*24\b/, "sdk job must run on Node 24");
  assert.doesNotMatch(block, /continue-on-error|if:\s*false/, "sdk job must not be optional");
});

test("the auto-merge guard is pinned to a shared revision", () => {
  const workflow = read(".github/workflows/auto-merge.yml");
  assert.match(workflow, /GUARD_REF:\s*[0-9a-f]{40}/, "auto-merge.yml must pin the shared guard commit");
  assert.match(workflow, /Dirgha-AI\/\.github\/\$\{GUARD_REF\}\/scripts\/auto-merge-guard\.mjs/);
});

test("the SDK package still exposes the scripts the gate runs", () => {
  const pkg = JSON.parse(read("packages/sdk/package.json"));
  assert.equal(pkg.scripts.test, "node --test test/*.test.ts");
  assert.equal(pkg.scripts.typecheck, "tsc -p tsconfig.json --noEmit");
});
