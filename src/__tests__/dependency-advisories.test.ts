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
 *
 * The Rust guards below do the same for T-289: ed25519-dalek 3.x is the
 * first release on curve25519-dalek 5.x, and 5.1.0 is where
 * RUSTSEC-2026-0620 (AVX-512 scalar multiplication) is fixed. The 2.x line
 * pins curve25519-dalek ^4, so a manifest downgrade silently reintroduces
 * the vulnerable 4.1.3 copy even though snow already resolves 5.1.0.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TAR_FLOOR = [8, 0, 2] as const;
const ED25519_DALEK_FLOOR = [3, 0, 0] as const;
const CURVE25519_DALEK_FLOOR = [5, 1, 0] as const;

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

function cargoLockVersions(lockText: string, packageName: string): string[] {
  return lockText
    .split("[[package]]")
    .map((block) => ({
      name: block.match(/^name = "([^"]+)"/m)?.[1],
      version: block.match(/^version = "([^"]+)"/m)?.[1],
    }))
    .filter((entry) => entry.name === packageName && entry.version)
    .map((entry) => entry.version as string);
}

describe("Rust workspace keeps the RUSTSEC-2026-0620 fix (T-289)", () => {
  it("declares ed25519-dalek at or above the curve25519-dalek 5 release", () => {
    const manifest = readFileSync(`${ROOT}Cargo.toml`, "utf8");
    const declared = manifest.match(
      /ed25519-dalek\s*=\s*\{[^}]*version\s*=\s*"(\d+(?:\.\d+){1,2})"/s,
    )?.[1];
    expect(declared, "workspace Cargo.toml ed25519-dalek requirement is missing").toBeTruthy();
    expect(
      versionAtLeast(declared as string, ED25519_DALEK_FLOOR),
      `ed25519-dalek ${declared} is below 3.0.0 and pins curve25519-dalek ^4 (RUSTSEC-2026-0620)`,
    ).toBe(true);
  });

  it("locks no ed25519-dalek or curve25519-dalek copy inside the advisory range", () => {
    const lock = readFileSync(`${ROOT}Cargo.lock`, "utf8");
    const floors: Array<[string, readonly number[]]> = [
      ["ed25519-dalek", ED25519_DALEK_FLOOR],
      ["curve25519-dalek", CURVE25519_DALEK_FLOOR],
    ];

    for (const [name, floor] of floors) {
      const copies = cargoLockVersions(lock, name);
      expect(copies.length, `${name} is missing from Cargo.lock`).toBeGreaterThan(0);
      for (const version of copies) {
        expect(
          versionAtLeast(version, floor),
          `${name}@${version} is inside the RUSTSEC-2026-0620 range (patched: ${name} >=${floor.join(".")})`,
        ).toBe(true);
      }
    }
  });
});
