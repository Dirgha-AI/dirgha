/**
 * Pins the built-CLI ACP slice to CI.
 *
 * The sharded control-plane full suite installs only the control-plane
 * package, so `acp.test.ts` skips with `needs_built_cli` there. This guard
 * fails if the dedicated job that builds the CLI and runs the ACP slice is
 * dropped, reordered, made conditional or allowed to pass with skips.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const JOB_NAME = "control-plane-acp-built-cli";

function jobBlock() {
  const lines = readFileSync(resolve(REPO_ROOT, ".github/workflows/ci-heavy.yml"), "utf8").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^  ${JOB_NAME}:\\s*$`).test(line));
  assert.notEqual(start, -1, `ci-heavy.yml has no ${JOB_NAME} job`);
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

test("ci-heavy.yml runs the ACP slice against a built CLI and rejects needs_built_cli skips", () => {
  const block = jobBlock();
  const build = block.search(/run:\s*npm run build\s*$/m);
  const slice = block.search(/node --test[^\n]*test\/acp\.test\.ts/);
  assert.notEqual(build, -1, "job must build the CLI (npm run build)");
  assert.notEqual(slice, -1, "job must run test/acp.test.ts");
  assert.ok(build < slice, "the CLI build must come before the ACP slice");
  assert.match(block, /npm ci --no-audit --no-fund/, "job must install dependencies");
  assert.match(block, /skipped/, "job must assert the skip count");
  assert.match(block, /needs_built_cli/, "job must name needs_built_cli as a failure");
  assert.doesNotMatch(block, /continue-on-error:\s*true/, "the ACP slice must not be allowed to fail silently");
  assert.doesNotMatch(block, /^\s*if:/m, "the ACP slice must not be conditionally skipped");
});
