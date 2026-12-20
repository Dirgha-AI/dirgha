/**
 * safety/soak.ts — bounded repeated-cycle harness for the nightly soak.
 *
 * A soak is not "run it a lot": it is a bounded loop with three checks that
 * fail loudly instead of being eyeballed:
 *
 *   - determinism: every cycle's digest must be identical;
 *   - leaks: leftover temp files, open handle growth and heap growth are
 *     measured around the loop;
 *   - growing state: an optional state file must not grow cycle over cycle.
 *
 * The entry point is `npm run soak` (documented in docs/validation/DRY_RUN.md);
 * the flow it drives is a dry-run pipeline, so the soak itself can never spend,
 * send or deploy.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SoakOptions<T> {
  /** Bounded number of cycles. Required: a soak without a bound is a hang. */
  cycles: number;
  /** One representative flow. Must be safe to call repeatedly. */
  flow: (cycle: number) => T | Promise<T>;
  /** Stable digest of a cycle's result. Default: JSON of the result. */
  digest?: (result: T) => string;
  /** Directory whose file count must not grow (temp files). */
  tempDir?: string;
  /** File whose byte size must not grow (state). */
  statePath?: string;
  /** Allowed heap growth across the whole soak. Default 32 MiB. */
  heapGrowthBudgetBytes?: number;
  /** Allowed handle growth across the whole soak. Default 2. */
  handleGrowthBudget?: number;
}

export interface SoakLeaks {
  tempFiles: boolean;
  handles: boolean;
  heap: boolean;
  state: boolean;
}

export interface SoakReport {
  cycles: number;
  digests: string[];
  /** True when every cycle produced the same digest. */
  deterministic: boolean;
  /** Baseline/delta measurements, in the order they were taken. */
  measurements: {
    tempFilesBefore: number;
    tempFilesAfter: number;
    handlesBefore: number;
    handlesAfter: number;
    heapBytesBefore: number;
    heapBytesAfter: number;
    stateBytesBefore: number;
    stateBytesAfter: number;
  };
  leaks: SoakLeaks;
  /** True only when deterministic and no leak was detected. */
  ok: boolean;
}

function countFiles(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) total += countFiles(full);
    else total += 1;
  }
  return total;
}

function sizeOf(path: string | undefined): number {
  if (!path) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Count live resources the process holds. Excludes the standard streams,
 * which are always present and are not a leak.
 */
function liveHandles(): number {
  const resources = process.getActiveResourcesInfo();
  return resources.filter(
    (name) => name !== "TTYWrap" && name !== "PipeWrap" && name !== "ProcessWrap",
  ).length;
}

function heapUsed(): number {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") gc();
  return process.memoryUsage().heapUsed;
}

/** Run a bounded soak. Throws only on misuse (cycles < 1); leaks are reported. */
export async function runSoak<T>(options: SoakOptions<T>): Promise<SoakReport> {
  if (!Number.isInteger(options.cycles) || options.cycles < 1) {
    throw new Error("runSoak: cycles must be a positive integer");
  }
  const digestOf = options.digest ?? ((result: T) => JSON.stringify(result));
  const tempDir = options.tempDir;
  const statePath = options.statePath;
  const heapBudget = options.heapGrowthBudgetBytes ?? 32 * 1024 * 1024;
  const handleBudget = options.handleGrowthBudget ?? 2;

  // Warm up once so lazy module/handle creation is not counted as a leak.
  await options.flow(0);

  const tempFilesBefore = tempDir ? countFiles(tempDir) : 0;
  const handlesBefore = liveHandles();
  const heapBytesBefore = heapUsed();
  const stateBytesBefore = sizeOf(statePath);

  const digests: string[] = [];
  for (let cycle = 1; cycle <= options.cycles; cycle += 1) {
    digests.push(digestOf(await options.flow(cycle)));
  }

  const tempFilesAfter = tempDir ? countFiles(tempDir) : 0;
  const handlesAfter = liveHandles();
  const heapBytesAfter = heapUsed();
  const stateBytesAfter = sizeOf(statePath);

  const leaks: SoakLeaks = {
    tempFiles: tempFilesAfter > tempFilesBefore,
    handles: handlesAfter > handlesBefore + handleBudget,
    heap: heapBytesAfter - heapBytesBefore > heapBudget,
    state: stateBytesAfter > stateBytesBefore,
  };
  const deterministic = new Set(digests).size <= 1;

  return {
    cycles: options.cycles,
    digests,
    deterministic,
    measurements: {
      tempFilesBefore,
      tempFilesAfter,
      handlesBefore,
      handlesAfter,
      heapBytesBefore,
      heapBytesAfter,
      stateBytesBefore,
      stateBytesAfter,
    },
    leaks,
    ok: deterministic && !Object.values(leaks).some(Boolean),
  };
}
