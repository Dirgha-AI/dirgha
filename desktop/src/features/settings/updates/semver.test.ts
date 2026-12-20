import { describe, expect, it } from "vitest";

import { compareSemver, isNewerVersion, parseSemver } from "./semver";

describe("semver", () => {
  it("parses core versions, prereleases and build metadata", () => {
    expect(parseSemver("2.1.3")).toEqual({
      major: 2,
      minor: 1,
      patch: 3,
      prerelease: [],
    });
    expect(parseSemver("v2.1.3-beta.2+sha.abc")).toEqual({
      major: 2,
      minor: 1,
      patch: 3,
      prerelease: ["beta", 2],
    });
  });

  it("rejects malformed versions", () => {
    for (const value of [
      "",
      "1",
      "1.2",
      "1.2.3.4",
      "01.2.3",
      "1.02.3",
      "1.2.3-",
      "1.2.3-alpha..1",
      "1.2.3-alpha.01",
      "not-a-version",
    ]) {
      expect(parseSemver(value), value).toBeNull();
    }
  });

  it("orders core versions numerically, not lexically", () => {
    expect(compareSemver("1.2.4", "1.2.3")).toBe(1);
    expect(compareSemver("1.10.0", "1.9.9")).toBe(1);
    expect(compareSemver("2.0.0", "10.0.0")).toBe(-1);
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
  });

  it("puts a prerelease below its release", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.1-alpha", "1.0.0")).toBe(1);
  });

  it("follows the spec's prerelease precedence chain", () => {
    const chain = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let index = 1; index < chain.length; index += 1) {
      expect(
        compareSemver(chain[index - 1]!, chain[index]!),
        `${chain[index - 1]} < ${chain[index]}`,
      ).toBe(-1);
    }
  });

  it("ignores build metadata", () => {
    expect(compareSemver("1.2.3+one", "1.2.3+two")).toBe(0);
    expect(isNewerVersion("1.2.3+one", "1.2.3")).toBe(false);
  });

  it("answers isNewerVersion and throws on invalid input", () => {
    expect(isNewerVersion("1.2.4", "1.2.3")).toBe(true);
    expect(isNewerVersion("1.2.3", "1.2.3")).toBe(false);
    expect(isNewerVersion("1.2.3-beta", "1.2.3")).toBe(false);
    expect(() => compareSemver("1.2", "1.2.3")).toThrow(RangeError);
  });
});
