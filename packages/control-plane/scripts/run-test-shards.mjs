#!/usr/bin/env node
/**
 * Deterministic sharding for the control-plane test suite.
 *
 * `npm test` runs the whole `test/**\/*.test.ts` glob in one process tree. On a
 * small host that takes 45+ minutes, so CI splits it across a matrix of jobs
 * with `--shard=<index>/<count>` (1-based index).
 *
 * The partition is enumeration-based, never a checked-in file list: every
 * `*.test.ts` under `test/` is collected recursively, sorted stably by its
 * POSIX-style relative path, and dealt round-robin into `count` shards. A new
 * test file therefore joins a shard automatically.
 *
 * Fail-closed rules (a usage/config error exits 2; a failed test run keeps the
 * test runner's exit code):
 *   - no test files found;
 *   - malformed `--shard`, a non-integer index/count, or an index out of range;
 *   - a shard with no files;
 *   - any file unassigned, assigned twice, or the union of shards differing
 *     from the enumerated set.
 *
 * Usage:
 *   node scripts/run-test-shards.mjs --shard=1/8            # run shard 1 of 8
 *   node scripts/run-test-shards.mjs --shard=1/8 --list     # print its files
 *   node scripts/run-test-shards.mjs --shard=1/8 --json     # machine-readable
 *   node scripts/run-test-shards.mjs --verify               # check the partition
 *   node scripts/run-test-shards.mjs --plan --json          # all shards, no run
 *
 * Exit codes: 0 ok / tests passed, 1 tests failed, 2 usage or partition error.
 * Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(HERE, "..");
export const TEST_DIR = resolve(PACKAGE_ROOT, "test");
const TEST_FILE = /\.test\.ts$/;

function toPosix(path) {
  return path.split(sep).join("/");
}

/** Stable code-unit sort; localeCompare would depend on the host locale. */
function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Every `test/**\/*.test.ts`, as sorted POSIX paths relative to PACKAGE_ROOT. */
export function enumerateTestFiles(packageRoot = PACKAGE_ROOT) {
  const testDir = resolve(packageRoot, "test");
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        found.push(toPosix(relative(packageRoot, full)));
      }
    }
  };
  walk(testDir);
  return found.sort(byCodeUnit);
}

/**
 * Parse `<index>/<count>` (1-based index). Throws a usage error on anything
 * malformed or out of range; the caller maps that to exit code 2.
 */
export function parseShard(value) {
  if (typeof value !== "string" || !/^\d+\/\d+$/.test(value.trim())) {
    throw new Error(`malformed --shard value ${JSON.stringify(value)}; expected <index>/<count>, e.g. 1/8`);
  }
  const [index, count] = value.trim().split("/").map(Number);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error(`invalid --shard value ${JSON.stringify(value)}; index and count must be positive integers`);
  }
  if (index < 1 || index > count) {
    throw new Error(`--shard index ${index} is out of range 1..${count}`);
  }
  return { index, count };
}

/** Round-robin deal of the sorted files into `count` shards (arrays, 0-based). */
export function assignShards(files, count) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`invalid shard count ${count}`);
  const shards = Array.from({ length: count }, () => []);
  files.forEach((file, i) => shards[i % count].push(file));
  return shards;
}

/**
 * Assert the partition is exact: no empty shard, no duplicate, no gap, and
 * the union equals the enumerated set. Throws with the offending files.
 */
export function assertPartition(files, shards) {
  if (files.length === 0) throw new Error("no test files found under test/**/*.test.ts");
  if (shards.length === 0) throw new Error("no shards");
  const expected = new Set(files);
  const seen = new Set();
  const duplicates = [];
  shards.forEach((shard, i) => {
    if (shard.length === 0) throw new Error(`shard ${i + 1}/${shards.length} is empty`);
    for (const file of shard) {
      if (seen.has(file) || !expected.has(file)) duplicates.push(file);
      seen.add(file);
    }
  });
  if (duplicates.length > 0) {
    throw new Error(`file(s) assigned twice or not enumerated: ${[...new Set(duplicates)].sort(byCodeUnit).join(", ")}`);
  }
  const missing = files.filter((file) => !seen.has(file));
  if (missing.length > 0) throw new Error(`file(s) unassigned: ${missing.join(", ")}`);
  if (seen.size !== expected.size) {
    throw new Error(`partition covers ${seen.size} file(s), enumeration has ${expected.size}`);
  }
}

/** The whole plan: { count, total, shards: string[][] } (0-based arrays). */
export function buildPlan(files, count) {
  const shards = assignShards(files, count);
  assertPartition(files, shards);
  return { count, total: files.length, shards };
}

/** CLI arguments → { list, json, verify, plan, help, shard }. */
export function parseArgs(argv) {
  const options = { list: false, json: false, verify: false, plan: false, help: false, shard: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--verify") options.verify = true;
    else if (arg === "--plan") options.plan = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--shard") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--shard needs a value <index>/<count>");
      options.shard = value;
      i += 1;
    } else if (arg.startsWith("--shard=")) options.shard = arg.slice("--shard=".length);
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  if ([options.list, options.verify, options.plan].filter(Boolean).length > 1) {
    throw new Error("choose one of --list, --verify, --plan");
  }
  if (options.list && options.json) throw new Error("--list and --json are mutually exclusive");
  return options;
}

function usage() {
  return [
    "usage: node scripts/run-test-shards.mjs --shard=<index>/<count> [--list|--json]",
    "       node scripts/run-test-shards.mjs --verify",
    "       node scripts/run-test-shards.mjs --plan [--json]",
  ].join("\n");
}

function fail(message) {
  console.error(`run-test-shards: ${message}`);
  console.error(usage());
  return 2;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    return fail(error.message);
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  let files;
  try {
    files = enumerateTestFiles();
  } catch (error) {
    return fail(`cannot enumerate test files: ${error.message}`);
  }

  if (options.verify) {
    let counts = [1];
    if (options.shard !== undefined) {
      try {
        counts = [parseShard(options.shard).count];
      } catch (error) {
        return fail(error.message);
      }
    }
    try {
      for (const count of counts) {
        const plan = buildPlan(files, count);
        console.log(`ok: ${plan.total} test file(s) across ${plan.count} shard(s): ${plan.shards.map((s) => s.length).join("/")}`);
      }
    } catch (error) {
      return fail(error.message);
    }
    return 0;
  }

  if (options.plan) {
    let count = 8;
    if (options.shard !== undefined) {
      try {
        ({ count } = parseShard(options.shard));
      } catch (error) {
        return fail(error.message);
      }
    }
    let plan;
    try {
      plan = buildPlan(files, count);
    } catch (error) {
      return fail(error.message);
    }
    if (options.json) {
      console.log(JSON.stringify({ count: plan.count, total: plan.total, shards: plan.shards }, null, 2));
    } else {
      plan.shards.forEach((shard, i) => console.log(`${i + 1}/${plan.count} (${shard.length}): ${shard.join(" ")}`));
    }
    return 0;
  }

  if (options.shard === undefined) return fail("--shard=<index>/<count> is required to run or list a shard");
  let parsed;
  let plan;
  try {
    parsed = parseShard(options.shard);
    plan = buildPlan(files, parsed.count);
  } catch (error) {
    return fail(error.message);
  }

  const assigned = plan.shards[parsed.index - 1];
  if (options.list) {
    for (const file of assigned) console.log(file);
    return 0;
  }
  if (options.json) {
    console.log(JSON.stringify({ shard: parsed.index, count: parsed.count, total: plan.total, files: assigned }, null, 2));
    return 0;
  }

  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=spec", ...assigned],
    { cwd: PACKAGE_ROOT, stdio: "inherit" },
  );
  if (result.error) return fail(`cannot start node: ${result.error.message}`);
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
