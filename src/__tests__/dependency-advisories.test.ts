import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Guard for the security overrides in package.json.
 *
 * `tar` reaches the tree through the optional voice/embeddings stack
 * (kokoro-js -> @huggingface/transformers -> onnxruntime-node), which asks for
 * `^7`. Every 7.x release is inside the affected range of the node-tar
 * extraction advisories (GHSA-25mm-r35j-6hgm, GHSA-3wwj-8j6r-q339 and the
 * rest of the November 2026 batch); the first patched release is 8.0.2. The
 * override is what keeps Dependabot quiet, so removing it silently puts ten
 * high-severity alerts back. This test fails the offline suite instead.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TAR_FLOOR = [8, 0, 2] as const;

type Lockfile = {
  packages?: Record<string, { version?: string }>;
};

type Manifest = {
  overrides?: Record<string, string>;
};

function versionAtLeast(version: string, floor: readonly number[]): boolean {
  const parts = version.split("-")[0].split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < floor.length; index += 1) {
    const actual = parts[index] ?? 0;
    if (actual !== floor[index]) return actual > floor[index];
  }
  return true;
}

describe("npm overrides keep advisory floors", () => {
  it("declares a tar override at or above the patched release", () => {
    const manifest = JSON.parse(
      readFileSync(`${ROOT}package.json`, "utf8"),
    ) as Manifest;
    const override = manifest.overrides?.tar;
    expect(override, "package.json overrides.tar is missing").toBeTruthy();

    const floor = override?.match(/>=\s*(\d+\.\d+\.\d+)/)?.[1];
    expect(floor, `overrides.tar must pin a >=x.y.z floor, got ${override}`).toBeTruthy();
    expect(versionAtLeast(floor as string, TAR_FLOOR)).toBe(true);
  });

  it("locks every tar copy to a release outside the advisory range", () => {
    const lock = JSON.parse(
      readFileSync(`${ROOT}package-lock.json`, "utf8"),
    ) as Lockfile;
    const copies = Object.entries(lock.packages ?? {}).filter(
      ([path]) => path === "tar" || path.endsWith("/tar"),
    );

    for (const [path, entry] of copies) {
      const version = entry.version ?? "0.0.0";
      expect(
        versionAtLeast(version, TAR_FLOOR),
        `${path}@${version} is inside the node-tar advisory range (<8.0.2)`,
      ).toBe(true);
    }
  });
});
