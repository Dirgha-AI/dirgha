import { describe, expect, it } from "vitest";

import {
  RELEASE_CHANNELS,
  RELEASE_PLATFORMS,
  validateReleaseManifest,
} from "./releaseManifest";

const SHA = "a".repeat(64);
const SIGNATURE = "c2lnbmF0dXJlLXRlc3QtMTIzNDU2Nzg5MA==";

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    version: "2.2.3",
    channel: "stable",
    minSupportedVersion: "2.0.0",
    notesUrl: "https://dirgha.ai/releases/desktop-v2.2.3",
    platforms: {
      "macos-arm64": {
        url: "https://downloads.dirgha.ai/2.2.3/Dirgha_2.2.3_aarch64.dmg",
        sha256: SHA,
        size: 104_857_600,
        signature: SIGNATURE,
      },
      "linux-x64": {
        url: "https://downloads.dirgha.ai/2.2.3/Dirgha_2.2.3_amd64.AppImage",
        sha256: SHA.toUpperCase(),
        size: 98_304_000,
        signature: SIGNATURE,
      },
    },
    ...overrides,
  };
}

function codes(input: unknown, options?: { currentVersion?: string }): string[] {
  const result = validateReleaseManifest(input, options);
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

describe("release manifest validation", () => {
  it("declares the stable/beta channels and supported platforms", () => {
    expect(RELEASE_CHANNELS).toEqual(["stable", "beta"]);
    expect(RELEASE_PLATFORMS).toEqual([
      "macos-arm64",
      "macos-x64",
      "windows-x64",
      "linux-x64",
    ]);
  });

  it("accepts a complete manifest and normalizes digests", () => {
    const result = validateReleaseManifest(manifest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.version).toBe("2.2.3");
      expect(result.manifest.channel).toBe("stable");
      expect(result.manifest.platforms["linux-x64"]?.sha256).toBe(SHA);
      expect(result.manifest.platforms["macos-arm64"]?.size).toBe(104_857_600);
    }
  });

  it("accepts every documented platform", () => {
    const platforms = Object.fromEntries(
      RELEASE_PLATFORMS.map((platform) => [
        platform,
        {
          url: `https://downloads.dirgha.ai/2.2.3/${platform}`,
          sha256: SHA,
          size: 1,
          signature: SIGNATURE,
        },
      ]),
    );
    expect(validateReleaseManifest(manifest({ platforms })).ok).toBe(true);
  });

  it("rejects a non-object manifest", () => {
    expect(codes(null)).toEqual(["not-object"]);
    expect(codes([])).toEqual(["not-object"]);
  });

  it("rejects an unknown channel and schema version", () => {
    expect(codes(manifest({ channel: "nightly" }))).toContain("channel-unknown");
    expect(codes(manifest({ schemaVersion: 2 }))).toContain("schema-version");
  });

  it("rejects missing or malformed artifact hashes, sizes and signatures", () => {
    const base = manifest();
    const platforms = { ...(base.platforms as Record<string, Record<string, unknown>>) };
    platforms["macos-arm64"] = {
      url: "https://downloads.dirgha.ai/2.2.3/x.dmg",
      size: 0,
    };
    const result = validateReleaseManifest({ ...base, platforms });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const found = result.issues.map((issue) => issue.code);
      expect(found).toContain("sha256-missing");
      expect(found).toContain("size-invalid");
      expect(found).toContain("signature-missing");
    }
    expect(codes(manifest({
      platforms: {
        "linux-x64": {
          url: "https://downloads.dirgha.ai/x",
          sha256: "not-a-digest",
          size: 10,
          signature: SIGNATURE,
        },
      },
    }))).toEqual(["sha256-invalid"]);
  });

  it("rejects unknown platforms, empty platform maps and insecure URLs", () => {
    expect(codes(manifest({ platforms: { "solaris-sparc": {} } }))).toContain(
      "platform-unknown",
    );
    expect(codes(manifest({ platforms: {} }))).toContain("platforms-empty");
    expect(codes(manifest({ notesUrl: "http://dirgha.ai/notes" }))).toContain(
      "notes-url-invalid",
    );
    const badUrl = manifest({
      platforms: {
        "linux-x64": {
          url: "https://user:pass@downloads.dirgha.ai/x",
          sha256: SHA,
          size: 10,
          signature: SIGNATURE,
        },
      },
    });
    expect(codes(badUrl)).toContain("artifact-url-invalid");
  });

  it("rejects a minSupportedVersion newer than the release", () => {
    expect(codes(manifest({ minSupportedVersion: "2.3.0" }))).toContain(
      "min-supported-newer-than-release",
    );
    expect(codes(manifest({ minSupportedVersion: "garbage" }))).toContain(
      "min-supported-invalid",
    );
  });

  it("refuses a version downgrade relative to the installed version", () => {
    expect(codes(manifest({ version: "2.2.2" }), { currentVersion: "2.2.3" })).toContain(
      "version-downgrade",
    );
    expect(codes(manifest({ version: "2.2.3" }), { currentVersion: "2.2.3" })).toEqual([]);
    expect(codes(manifest({ version: "2.2.4" }), { currentVersion: "2.2.3" })).toEqual([]);
    expect(codes(manifest(), { currentVersion: "dev" })).toContain(
      "current-version-invalid",
    );
  });
});
