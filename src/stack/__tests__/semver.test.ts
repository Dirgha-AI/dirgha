import { describe, expect, it } from "vitest";
import {
  compareVersions,
  isExactVersionRange,
  isValidVersionRange,
  maxSatisfying,
  parseVersion,
  satisfiesRange,
} from "../semver.js";

describe("stack semver ranges", () => {
  it("matches exact versions with or without a leading v", () => {
    expect(satisfiesRange("1.4.0", "1.4.0")).toBe(true);
    expect(satisfiesRange("v1.4.0", "1.4.0")).toBe(true);
    expect(satisfiesRange("1.4.0", "=1.4.0")).toBe(true);
    expect(satisfiesRange("1.4.1", "1.4.0")).toBe(false);
  });

  it("resolves caret ranges with npm upper bounds", () => {
    expect(satisfiesRange("1.9.9", "^1.4.0")).toBe(true);
    expect(satisfiesRange("2.0.0", "^1.4.0")).toBe(false);
    expect(satisfiesRange("1.3.9", "^1.4.0")).toBe(false);
    expect(satisfiesRange("0.3.9", "^0.3.0")).toBe(true);
    expect(satisfiesRange("0.4.0", "^0.3.0")).toBe(false);
    expect(satisfiesRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesRange("0.0.4", "^0.0.3")).toBe(false);
  });

  it("resolves tilde ranges", () => {
    expect(satisfiesRange("1.4.9", "~1.4.0")).toBe(true);
    expect(satisfiesRange("1.5.0", "~1.4.0")).toBe(false);
    expect(satisfiesRange("1.4.0", "~1.4")).toBe(true);
    expect(satisfiesRange("1.5.0", "~1.4")).toBe(false);
    expect(satisfiesRange("1.9.0", "~1")).toBe(true);
    expect(satisfiesRange("2.0.0", "~1")).toBe(false);
  });

  it("resolves comparator AND sets, OR sets, hyphen ranges and wildcards", () => {
    expect(satisfiesRange("1.5.0", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfiesRange("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfiesRange("3.1.0", "^1.0.0 || ^3.0.0")).toBe(true);
    expect(satisfiesRange("2.0.0", "^1.0.0 || ^3.0.0")).toBe(false);
    expect(satisfiesRange("1.5.0", "1.2.3 - 2.3.4")).toBe(true);
    expect(satisfiesRange("2.3.5", "1.2.3 - 2.3.4")).toBe(false);
    expect(satisfiesRange("1.7.0", "1.x")).toBe(true);
    expect(satisfiesRange("2.0.0", "1.x")).toBe(false);
    expect(satisfiesRange("1.4.9", "1.4.*")).toBe(true);
    expect(satisfiesRange("9.9.9", "*")).toBe(true);
  });

  it("excludes prereleases from ranges that do not mention one", () => {
    expect(satisfiesRange("1.4.0-beta.1", "^1.0.0")).toBe(false);
    expect(satisfiesRange("1.4.0-beta.1", "1.4.0-beta.1")).toBe(true);
    expect(satisfiesRange("1.4.0-beta.2", ">=1.4.0-alpha.1 <1.4.0")).toBe(true);
  });

  it("rejects invalid ranges and versions", () => {
    expect(isValidVersionRange("latest")).toBe(false);
    expect(isValidVersionRange("")).toBe(false);
    expect(isValidVersionRange(">=banana")).toBe(false);
    expect(isValidVersionRange("^1.2.3")).toBe(true);
    expect(parseVersion("not-a-version")).toBeNull();
  });

  it("classifies exact ranges for legacy diagnostics", () => {
    expect(isExactVersionRange("1.4.0")).toBe(true);
    expect(isExactVersionRange("v1.4.0")).toBe(true);
    expect(isExactVersionRange("^1.4.0")).toBe(false);
    expect(isExactVersionRange("1.x")).toBe(false);
    expect(isExactVersionRange(">=1.0.0 <2.0.0")).toBe(false);
  });

  it("orders versions and picks the highest satisfying candidate", () => {
    const parsed = (version: string) => parseVersion(version)!;
    expect(compareVersions(parsed("1.4.0"), parsed("1.3.9"))).toBeGreaterThan(0);
    expect(compareVersions(parsed("1.4.0-alpha"), parsed("1.4.0"))).toBeLessThan(0);
    expect(maxSatisfying(["1.3.9", "1.4.0", "2.0.0"], "^1.3.0")).toBe("1.4.0");
    expect(maxSatisfying(["1.3.9"], "^2.0.0")).toBeNull();
  });
});
