/**
 * Deterministic fixture repo for the benchmark hill-climb loop.
 *
 * The fixture's metric is a deterministic work-unit count (lower is better)
 * plus a checksum that must stay constant, so tests exercise the measurement,
 * noise-threshold, and correctness gates without wall-clock flakiness.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";
import type { BenchmarkCandidate } from "./hill-climb.js";

const pexec = promisify(execFile);

export const FIXTURE_BENCHMARK_SCRIPT = "bench.mjs";
export const FIXTURE_TARGET_FILE = "candidate.mjs";

export const FIXTURE_BENCHMARK_SOURCE = `import { metric, unit, checksum } from "./candidate.mjs";

const LIMIT = 20000;
const value = metric(LIMIT);
if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
  throw new Error("candidate metric must be a finite non-negative number");
}
const check = checksum(LIMIT);
console.log(JSON.stringify({ metric: value, unit, checksum: check }));
`;

export const FIXTURE_BASELINE_SOURCE = `export const unit = "work-units";

export function metric(limit) {
  return limit;
}

export function checksum(limit) {
  let total = 0;
  for (let i = 0; i < limit; i += 1) {
    total = (total + i * 3) % 1000003;
  }
  return total;
}
`;

export const FIXTURE_IMPROVED_SOURCE = `export const unit = "work-units";

export function metric(limit) {
  return 1;
}

export function checksum(limit) {
  return (3 * limit * (limit - 1) / 2) % 1000003;
}
`;

export const FIXTURE_NOISE_SOURCE = `export const unit = "work-units";

export function metric(limit) {
  return limit - Math.floor(limit * 0.005);
}

export function checksum(limit) {
  let total = 0;
  for (let i = 0; i < limit; i += 1) {
    total = (total + i * 3) % 1000003;
  }
  return total;
}
`;

export const FIXTURE_REGRESSED_SOURCE = `export const unit = "work-units";

export function metric(limit) {
  return limit + 1000;
}

export function checksum(limit) {
  let total = 0;
  for (let i = 0; i < limit; i += 1) {
    total = (total + i * 3) % 1000003;
  }
  return total;
}
`;

export const FIXTURE_BROKEN_SOURCE = `export const unit = "work-units";

export function metric() {
  return 1;
}

export function checksum() {
  return 0;
}
`;

export function fixtureCandidates(): BenchmarkCandidate[] {
  return [
    {
      id: "improved",
      description: "replace loop with closed form",
      filePath: FIXTURE_TARGET_FILE,
      content: FIXTURE_IMPROVED_SOURCE,
    },
    {
      id: "noise",
      description: "sub-threshold micro tweak",
      filePath: FIXTURE_TARGET_FILE,
      content: FIXTURE_NOISE_SOURCE,
    },
    {
      id: "regressed",
      description: "slower candidate",
      filePath: FIXTURE_TARGET_FILE,
      content: FIXTURE_REGRESSED_SOURCE,
    },
    {
      id: "broken",
      description: "wrong result with lower metric",
      filePath: FIXTURE_TARGET_FILE,
      content: FIXTURE_BROKEN_SOURCE,
    },
  ];
}

/** Create a committed git repo at `root` containing the fixture benchmark. */
export async function createFixtureBenchmarkRepo(
  root: string,
): Promise<{ repoRoot: string; benchmarkScript: string; targetFile: string }> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, FIXTURE_BENCHMARK_SCRIPT), FIXTURE_BENCHMARK_SOURCE, "utf8");
  await writeFile(join(root, FIXTURE_TARGET_FILE), FIXTURE_BASELINE_SOURCE, "utf8");
  await pexec("git", ["init", "--quiet"], { cwd: root, env: safeEnvironment() });
  await pexec("git", ["add", FIXTURE_BENCHMARK_SCRIPT, FIXTURE_TARGET_FILE], {
    cwd: root,
    env: safeEnvironment(),
  });
  await pexec(
    "git",
    [
      "-c",
      "user.name=Dirgha Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture baseline",
    ],
    { cwd: root, env: safeEnvironment() },
  );
  return { repoRoot: root, benchmarkScript: FIXTURE_BENCHMARK_SCRIPT, targetFile: FIXTURE_TARGET_FILE };
}
