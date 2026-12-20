/**
 * DESK-33: the desktop package version must stay aligned with the root
 * release version, including the lockfile root entries that `npm ci` reads.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function desktopRoot(): string {
  try {
    const url = new URL("../", import.meta.url);
    if (url.protocol === "file:") return fileURLToPath(url);
  } catch {
    // jsdom may give import.meta.url a non-file scheme.
  }
  return process.cwd().endsWith("desktop")
    ? process.cwd()
    : resolve(process.cwd(), "desktop");
}

function readJson(relativeToDesktop: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(resolve(desktopRoot(), relativeToDesktop), "utf8"),
  ) as Record<string, unknown>;
}

describe("desktop version alignment", () => {
  const root = readJson("../package.json");
  const desktop = readJson("package.json");
  const lock = readJson("package-lock.json") as {
    version?: unknown;
    packages?: Record<string, { version?: unknown }>;
  };

  it("desktop/package.json matches the root package version", () => {
    expect(typeof root.version).toBe("string");
    expect(desktop.version).toBe(root.version);
  });

  it("desktop/package-lock.json root entries match the same version", () => {
    expect(lock.version).toBe(root.version);
    expect(lock.packages?.[""]?.version).toBe(root.version);
  });

  it("reports a SemVer-looking version, not an empty or placeholder value", () => {
    expect(root.version).toMatch(/^\d+\.\d+\.\d+(?:[-+].+)?$/);
  });

  it("desktop README heading names the same version", () => {
    const readme = readFileSync(resolve(desktopRoot(), "README.md"), "utf8");
    expect(readme.split("\n")[0]).toContain(`(v${String(root.version)})`);
  });
});
