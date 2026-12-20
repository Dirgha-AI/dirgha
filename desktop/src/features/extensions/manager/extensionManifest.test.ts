import { describe, expect, it } from "vitest";

import {
  EXTENSION_CAPABILITIES,
  ExtensionManifestError,
  isExtensionCapability,
  isExtensionVersion,
  parseExtensionManifest,
} from "./extensionManifest";

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "dirgha.extension/1",
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    entry: "index.mjs",
    capabilities: ["tools:provide", "filesystem:read"],
    ...overrides,
  });
}

function issuesOf(text: string): string[] {
  try {
    parseExtensionManifest(text);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ExtensionManifestError);
    return (error as ExtensionManifestError).issues;
  }
  throw new Error("expected the manifest to be refused");
}

describe("parseExtensionManifest", () => {
  it("accepts a complete manifest and keeps canonical capability order", () => {
    const parsed = parseExtensionManifest(
      manifest({ capabilities: ["filesystem:read", "tools:provide", "tools:provide"] }),
    );
    expect(parsed.id).toBe("acme.review-tools");
    expect(parsed.version).toBe("1.2.0");
    expect(parsed.entry).toBe("index.mjs");
    expect(parsed.capabilities).toEqual(["tools:provide", "filesystem:read"]);
  });

  it("accepts an optional description and an empty capability set", () => {
    const parsed = parseExtensionManifest(
      manifest({ description: undefined, capabilities: [] }),
    );
    expect(parsed.description).toBe("");
    expect(parsed.capabilities).toEqual([]);
  });

  it("normalises a ./ entry and accepts prerelease versions", () => {
    const parsed = parseExtensionManifest(
      manifest({ entry: "./dist/index.mjs", version: "2.0.0-rc.1" }),
    );
    expect(parsed.entry).toBe("dist/index.mjs");
    expect(parsed.version).toBe("2.0.0-rc.1");
  });

  it("refuses malformed JSON", () => {
    expect(issuesOf("{not json")).toEqual([
      expect.stringContaining("not valid JSON"),
    ]);
  });

  it("refuses a non-object manifest", () => {
    expect(issuesOf("[]")).toEqual(["The manifest must be a JSON object."]);
  });

  it("names every missing required field", () => {
    const issues = issuesOf(manifest({ id: "", name: 7, version: "one", entry: "" }));
    expect(issues.join(" ")).toMatch(/id must be a non-empty string/);
    expect(issues.join(" ")).toMatch(/name must be a non-empty string/);
    expect(issues.join(" ")).toMatch(/version must look like/);
    expect(issues.join(" ")).toMatch(/entry must be a non-empty string/);
  });

  it("refuses the wrong schema", () => {
    expect(issuesOf(manifest({ schema: "dirgha.extension/2" })).join(" ")).toMatch(
      /schema must be "dirgha.extension\/1"/,
    );
  });

  it("refuses an unknown capability instead of hiding it", () => {
    const issues = issuesOf(manifest({ capabilities: ["tools:provide", "shell:root"] }));
    expect(issues.join(" ")).toMatch(/unsupported capability "shell:root"/);
    expect(issues.join(" ")).toMatch(/cannot show/);
  });

  it("refuses a non-array capability list", () => {
    expect(issuesOf(manifest({ capabilities: "tools:provide" })).join(" ")).toMatch(
      /capabilities must be an array/,
    );
  });

  it.each([
    ["../outside.mjs", "a parent path"],
    ["/usr/local/index.mjs", "an absolute path"],
    ["dist/index.ts", "a non-module extension"],
    ["dist//index.mjs", "an empty path segment"],
  ])("refuses entry %s (%s)", (entry) => {
    expect(issuesOf(manifest({ entry })).join(" ")).toMatch(/entry must be a relative/);
  });

  it("refuses an id with uppercase letters and an over-long name", () => {
    const issues = issuesOf(manifest({ id: "AcmeTools", name: "n".repeat(81) }));
    expect(issues.join(" ")).toMatch(/id must be lowercase/);
    expect(issues.join(" ")).toMatch(/name must be at most 80/);
  });
});

describe("capability and version guards", () => {
  it("only accepts names from the closed vocabulary", () => {
    for (const capability of EXTENSION_CAPABILITIES) {
      expect(isExtensionCapability(capability)).toBe(true);
    }
    expect(isExtensionCapability("shell:root")).toBe(false);
    expect(isExtensionCapability(42)).toBe(false);
  });

  it("accepts release, prerelease and build-free semver only", () => {
    expect(isExtensionVersion("1.0.0")).toBe(true);
    expect(isExtensionVersion("1.0.0-beta.2")).toBe(true);
    expect(isExtensionVersion("v1.0.0")).toBe(false);
    expect(isExtensionVersion("1.0")).toBe(false);
    expect(isExtensionVersion(undefined)).toBe(false);
  });
});
