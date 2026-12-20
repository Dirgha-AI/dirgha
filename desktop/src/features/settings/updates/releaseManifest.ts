/**
 * Release manifest validation for the desktop update feed.
 *
 * The format is documented in desktop/release-manifest.json. Validation fails
 * closed: an unknown channel, an incomplete artifact (missing digest, size or
 * signature), a malformed URL or a version older than the installation all
 * produce explicit issues instead of a silently accepted release.
 */

import { compareSemver, parseSemver } from "./semver";

export const RELEASE_CHANNELS = ["stable", "beta"] as const;
export const RELEASE_PLATFORMS = [
  "macos-arm64",
  "macos-x64",
  "windows-x64",
  "linux-x64",
] as const;

export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];

export interface ReleaseArtifact {
  url: string;
  sha256: string;
  size: number;
  signature: string;
}

export interface ReleaseManifest {
  schemaVersion: 1;
  version: string;
  channel: ReleaseChannel;
  minSupportedVersion: string;
  notesUrl: string;
  publishedAt?: string;
  platforms: Partial<Record<ReleasePlatform, ReleaseArtifact>>;
}

export interface ManifestIssue {
  code: string;
  field: string;
  message: string;
}

export type ManifestValidationResult =
  | { ok: true; manifest: ReleaseManifest }
  | { ok: false; issues: ManifestIssue[] };

export interface ManifestValidationOptions {
  /** Installed version; a manifest older than this is refused as a downgrade. */
  currentVersion?: string;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/=_-]{16,}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value || value === "") {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

function validateArtifact(
  platform: string,
  value: unknown,
  issues: ManifestIssue[],
): ReleaseArtifact | null {
  const field = `platforms.${platform}`;
  if (!isRecord(value)) {
    issues.push({
      code: "artifact-missing",
      field,
      message: "installer artifact must be an object with url, sha256, size and signature",
    });
    return null;
  }
  let valid = true;
  if (!isHttpsUrl(value.url)) {
    issues.push({
      code: "artifact-url-invalid",
      field: `${field}.url`,
      message: "artifact URL must be an absolute HTTPS URL without credentials or fragment",
    });
    valid = false;
  }
  if (typeof value.sha256 !== "string" || value.sha256.trim() === "") {
    issues.push({
      code: "sha256-missing",
      field: `${field}.sha256`,
      message: "artifact sha256 digest is required",
    });
    valid = false;
  } else if (!SHA256_PATTERN.test(value.sha256)) {
    issues.push({
      code: "sha256-invalid",
      field: `${field}.sha256`,
      message: "artifact sha256 must be 64 hex characters",
    });
    valid = false;
  }
  if (
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0
  ) {
    issues.push({
      code: "size-invalid",
      field: `${field}.size`,
      message: "artifact size must be a positive integer number of bytes",
    });
    valid = false;
  }
  if (typeof value.signature !== "string" || value.signature.trim() === "") {
    issues.push({
      code: "signature-missing",
      field: `${field}.signature`,
      message: "artifact signature is required",
    });
    valid = false;
  } else if (!SIGNATURE_PATTERN.test(value.signature)) {
    issues.push({
      code: "signature-invalid",
      field: `${field}.signature`,
      message: "artifact signature must be at least 16 base64 characters",
    });
    valid = false;
  }
  if (!valid) return null;
  return {
    url: value.url as string,
    sha256: (value.sha256 as string).toLowerCase(),
    size: value.size as number,
    signature: value.signature as string,
  };
}

export function validateReleaseManifest(
  input: unknown,
  options: ManifestValidationOptions = {},
): ManifestValidationResult {
  const issues: ManifestIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [
        {
          code: "not-object",
          field: "",
          message: "release manifest must be a JSON object",
        },
      ],
    };
  }
  if (input.schemaVersion !== 1) {
    issues.push({
      code: "schema-version",
      field: "schemaVersion",
      message: "release manifest schemaVersion must be 1",
    });
  }
  const version = typeof input.version === "string" ? input.version.trim() : "";
  const parsedVersion = parseSemver(version);
  if (!parsedVersion) {
    issues.push({
      code: "version-invalid",
      field: "version",
      message: "release version must be a semantic version",
    });
  }
  const channel = input.channel;
  if (
    typeof channel !== "string" ||
    !(RELEASE_CHANNELS as readonly string[]).includes(channel)
  ) {
    issues.push({
      code: "channel-unknown",
      field: "channel",
      message: "channel must be one of stable or beta",
    });
  }
  const minSupported =
    typeof input.minSupportedVersion === "string"
      ? input.minSupportedVersion.trim()
      : "";
  const parsedMin = parseSemver(minSupported);
  if (!parsedMin) {
    issues.push({
      code: "min-supported-invalid",
      field: "minSupportedVersion",
      message: "minSupportedVersion must be a semantic version",
    });
  } else if (parsedVersion && compareSemver(minSupported, version) > 0) {
    issues.push({
      code: "min-supported-newer-than-release",
      field: "minSupportedVersion",
      message: "minSupportedVersion cannot be newer than the release version",
    });
  }
  if (!isHttpsUrl(input.notesUrl)) {
    issues.push({
      code: "notes-url-invalid",
      field: "notesUrl",
      message: "notesUrl must be an absolute HTTPS URL without credentials or fragment",
    });
  }
  if (
    input.publishedAt !== undefined &&
    (typeof input.publishedAt !== "string" ||
      Number.isNaN(Date.parse(input.publishedAt)))
  ) {
    issues.push({
      code: "published-at-invalid",
      field: "publishedAt",
      message: "publishedAt must be an ISO-8601 timestamp when present",
    });
  }
  const platforms: Partial<Record<ReleasePlatform, ReleaseArtifact>> = {};
  if (!isRecord(input.platforms)) {
    issues.push({
      code: "platforms-missing",
      field: "platforms",
      message: "platforms must be an object keyed by platform",
    });
  } else {
    const entries = Object.entries(input.platforms);
    if (entries.length === 0) {
      issues.push({
        code: "platforms-empty",
        field: "platforms",
        message: "platforms must contain at least one installer artifact",
      });
    }
    for (const [platform, value] of entries) {
      if (!(RELEASE_PLATFORMS as readonly string[]).includes(platform)) {
        issues.push({
          code: "platform-unknown",
          field: `platforms.${platform}`,
          message: `unknown platform; expected one of ${RELEASE_PLATFORMS.join(", ")}`,
        });
        continue;
      }
      const artifact = validateArtifact(platform, value, issues);
      if (artifact) {
        platforms[platform as ReleasePlatform] = artifact;
      }
    }
  }

  if (options.currentVersion !== undefined) {
    const current = options.currentVersion.trim();
    if (!parseSemver(current)) {
      issues.push({
        code: "current-version-invalid",
        field: "currentVersion",
        message: "installed version must be a semantic version",
      });
    } else if (parsedVersion && compareSemver(version, current) < 0) {
      issues.push({
        code: "version-downgrade",
        field: "version",
        message: `release ${version} is older than the installed ${current}`,
      });
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      version,
      channel: channel as ReleaseChannel,
      minSupportedVersion: minSupported,
      notesUrl: input.notesUrl as string,
      ...(typeof input.publishedAt === "string"
        ? { publishedAt: input.publishedAt }
        : {}),
      platforms,
    },
  };
}
