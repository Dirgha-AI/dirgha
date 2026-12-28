/**
 * Pins the full control-plane suite to CI, shard by shard.
 *
 * The control-plane suite is ~100 test files. It is run by the
 * `control-plane-full-suite` matrix job through
 * packages/control-plane/scripts/run-test-shards.mjs, which enumerates the
 * actual `test/**\/*.test.ts` tree and deals it into shards. This guard is
 * deliberately text-based (no YAML dependency, node builtins only) so it can
 * run in the docs-freeze job, which has no `npm ci`.
 *
 * It fails if:
 *   - the workflow job, the shard command, the matrix list or a shard index is
 *     dropped, duplicated or out of range;
 *   - the denominator in the run command differs from the matrix length;
 *   - the job skips, excludes or filters tests (or is allowed to fail);
 *   - any test file is unassigned, assigned twice or not enumerated (the
 *     partition is recomputed from the live tree, never a hardcoded list);
 *   - a shard is empty;
 *   - a newly added test file would not join a shard;
 *   - the npm script or this guard's wiring into `test:docs` disappears.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assignShards,
  buildPlan,
  enumerateTestFiles,
  parseShard,
} from "../../packages/control-plane/scripts/run-test-shards.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const JOB_NAME = "control-plane-full-suite";

function readJson(relativePath) {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), "utf8"));
}

/** The job's YAML block: its header line through the next 2-space job key. */
function jobBlock() {
  const lines = readFileSync(resolve(REPO_ROOT, ".github/workflows/ci-heavy.yml"), "utf8").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^  ${JOB_NAME}:\\s*$`).test(line));
  assert.notEqual(start, -1, `ci-heavy.yml has no ${JOB_NAME} job`);
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

function matrixShards(block) {
  const match = /^\s+shard:\s*\[([^\]]*)\]\s*$/m.exec(block);
  assert.ok(match, `${JOB_NAME} has no \`shard: [...]\` matrix list`);
  return match[1]
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(Number);
}

test("ci-heavy.yml runs the full control-plane suite in a sharded matrix job", () => {
  const block = jobBlock();

  assert.match(block, /working-directory:\s*packages\/control-plane/, "job must run in packages/control-plane");
  assert.match(block, /npm ci --no-audit --no-fund/, "job must install the package dependencies");
  const timeout = /timeout-minutes:\s*(\d+)/.exec(block);
  assert.ok(timeout, "job needs an explicit timeout");
  assert.ok(Number(timeout[1]) > 0 && Number(timeout[1]) <= 60, `unexpected timeout ${timeout[1]} minutes`);

  // Fail closed on anything that could silently drop shards or tests.
  assert.doesNotMatch(block, /continue-on-error:\s*true/, "shards must not be allowed to fail silently");
  assert.doesNotMatch(block, /^\s*if:/m, "shards must not be conditionally skipped");
  for (const forbidden of ["--exclude", "--skip", "--test-name-pattern", "--test-skip-pattern", "grep -v"]) {
    assert.ok(!block.includes(forbidden), `job must not filter tests with ${forbidden}`);
  }

  const shards = matrixShards(block);
  assert.deepEqual(
    shards,
    Array.from({ length: shards.length }, (_, i) => i + 1),
    "matrix shard list must be exactly 1..N with no duplicate, gap or out-of-range entry",
  );

  // Every matrix entry runs the same command via `matrix.shard`; a dropped
  // matrix entry or a dropped step therefore fails here.
  const commands = [...block.matchAll(/--shard=\$\{\{\s*matrix\.shard\s*\}\}\/(\d+)/g)];
  assert.ok(commands.length >= 1, "the job never invokes --shard=${{ matrix.shard }}/<count>");
  for (const command of commands) {
    assert.equal(
      Number(command[1]),
      shards.length,
      `run command denominator ${command[1]} does not match the ${shards.length}-entry matrix`,
    );
  }
  assert.match(block, /run:\s*npm run test:shard -- --shard=\$\{\{ matrix\.shard \}\}\/\d+/, "the job must run the shard script");
});

test("the shard partition covers every control-plane test file exactly once", () => {
  const shardCount = matrixShards(jobBlock()).length;
  const files = enumerateTestFiles(resolve(REPO_ROOT, "packages/control-plane"));

  // Enumeration is the source of truth: an empty tree is a failure, and
  // buildPlan throws on an empty shard, a duplicate or a missing file.
  assert.ok(files.length > 0, "no test files enumerated");
  const plan = buildPlan(files, shardCount);
  assert.equal(plan.count, shardCount);
  assert.equal(plan.shards.length, shardCount);
  assert.equal(plan.shards.flat().length, files.length);

  const seen = new Set();
  for (const shard of plan.shards) {
    for (const file of shard) {
      assert.ok(!seen.has(file), `${file} is assigned twice`);
      seen.add(file);
    }
  }
  assert.deepEqual([...seen].sort(), [...files].sort(), "union of shards differs from the enumerated set");

  // A file added tomorrow joins a shard automatically: assignment is
  // positional over the sorted enumeration, not a checked-in list.
  const synthetic = "test/zz-synthetic-new-suite.test.ts";
  const withNewFile = buildPlan([...files, synthetic].sort(), shardCount);
  const owners = withNewFile.shards.filter((shard) => shard.includes(synthetic));
  assert.equal(owners.length, 1, `${synthetic} must land in exactly one shard`);
});

test("the shard script is wired into the package and this guard into test:docs", () => {
  const controlPlaneScripts = readJson("packages/control-plane/package.json").scripts;
  assert.match(controlPlaneScripts["test:shard"] ?? "", /scripts\/run-test-shards\.mjs/);

  const rootScripts = readJson("package.json").scripts;
  assert.ok(
    (rootScripts["test:docs"] ?? "").includes("scripts/__tests__/ci-control-plane-full-suite.test.mjs"),
    "root test:docs must run this guard",
  );
});

test("shard parsing rejects malformed and out-of-range values", () => {
  assert.deepEqual(parseShard("1/8"), { index: 1, count: 8 });
  assert.deepEqual(parseShard("8/8"), { index: 8, count: 8 });
  for (const bad of ["0/8", "9/8", "1/0", "1", "a/b", "1/8/2", "-1/8", "1.5/8", ""]) {
    assert.throws(() => parseShard(bad), undefined, `parseShard should reject ${JSON.stringify(bad)}`);
  }

  // Round-robin is deterministic and count-preserving.
  const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];
  assert.deepEqual(assignShards(files, 2), [["a.test.ts", "c.test.ts", "e.test.ts"], ["b.test.ts", "d.test.ts"]]);
  assert.deepEqual(assignShards(files, 3), [["a.test.ts", "d.test.ts"], ["b.test.ts", "e.test.ts"], ["c.test.ts"]]);
  assert.throws(() => assignShards(files, 0));
});
