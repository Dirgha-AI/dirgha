import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";

/**
 * Guard for the suite-wide HOME redirect (src/__tests__/setup/hermetic-home.ts).
 * If this fails, running the suite can write to — or delete from — the
 * developer's real ~/.dirgha.
 */
describe("test environment is hermetic", () => {
  it("resolves the home directory inside the temp dir", () => {
    const home = homedir();
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(home.split(sep).slice(-1)[0].startsWith("dirgha-home-")).toBe(true);
  });

  it("keeps the sandbox home per test file and empty on arrival", () => {
    expect(existsSync(join(homedir(), ".dirgha"))).toBe(false);
    expect(readdirSync(homedir())).toEqual([]);
  });
});
