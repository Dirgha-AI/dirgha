/**
 * Lean toolchain detection.
 *
 * Detection is a pure PATH lookup: candidate files are stat'ed and checked for
 * execute permission, never spawned. That keeps `dirgha formal check` cheap
 * and means a missing toolchain is reported honestly as `unavailable` instead
 * of executing an arbitrary binary or pretending a proof passed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { LeanToolchain } from "./types.js";

export interface DetectLeanOptions {
  pathEnv?: string;
  platform?: NodeJS.Platform;
}

export const MISSING_LEAN_REASON =
  "lean toolchain not found on PATH (looked up without executing any binary)";

export function detectLeanToolchain(options: DetectLeanOptions = {}): LeanToolchain {
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const platform = options.platform ?? process.platform;
  const names =
    platform === "win32"
      ? ["lean.exe", "lean.cmd", "lean.bat", "lean"]
      : ["lean"];
  const dirs = pathEnv
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        const info = statSync(candidate);
        if (!info.isFile()) continue;
        if (platform !== "win32") {
          accessSync(candidate, constants.X_OK);
        }
        return { available: true, binaryPath: candidate };
      } catch {
        // Not here, not a regular file, or not executable: keep looking.
      }
    }
  }

  return { available: false, reason: MISSING_LEAN_REASON };
}
