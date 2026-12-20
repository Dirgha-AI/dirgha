/**
 * Update channel: check-for-update abstraction, staged rollout and consent.
 *
 * The desktop shell owns the actual Tauri updater endpoint; this module is
 * the injectable, testable policy in front of it:
 * - a release is offered only on a channel the installation subscribes to
 *   (`stable` installs see stable; `beta` installs see beta and stable);
 * - a staged rollout hides a release from an installation until its
 *   deterministic bucket falls inside the rollout percentage;
 * - an offline or failed check is reported as itself, never as "up to date";
 * - installation never runs without explicit consent.
 */

import {
  validateReleaseManifest,
  type ReleaseManifest,
} from "./releaseManifest";
import { compareSemver, isNewerVersion, parseSemver } from "./semver";

export type UpdateChannel = "stable" | "beta";

export interface ReleaseEntry {
  version: string;
  channel: UpdateChannel;
  /** 0-100. 100 means the release is fully rolled out. */
  rolloutPercent: number;
  notes?: string | null;
  /** Verified manifest for releases that came from the manifest feed. */
  manifest?: ReleaseManifest;
}

export type ReleaseFetchResult =
  | { kind: "ok"; releases: ReleaseEntry[] }
  | { kind: "offline"; message?: string }
  | { kind: "error"; message: string };

export interface UpdateCheckOptions {
  currentVersion: string;
  channel: UpdateChannel;
  /** Stable per installation; decides the staged-rollout bucket. */
  installId: string;
  fetchReleases(): Promise<ReleaseFetchResult>;
}

export type UpdateCheckResult =
  | { kind: "up-to-date"; currentVersion: string; channel: UpdateChannel }
  | {
      kind: "available";
      currentVersion: string;
      channel: UpdateChannel;
      release: ReleaseEntry;
    }
  | {
      kind: "offline";
      currentVersion: string;
      channel: UpdateChannel;
      message: string;
    }
  | {
      kind: "error";
      currentVersion: string;
      channel: UpdateChannel;
      message: string;
    };

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return value === "stable" || value === "beta";
}

/** Beta installations also receive stable releases; stable never sees beta. */
export function channelAccepts(
  subscriber: UpdateChannel,
  release: UpdateChannel,
): boolean {
  return subscriber === "beta" || release === "stable";
}

/** FNV-1a, 32-bit: deterministic across runs and platforms. */
export function rolloutBucket(installId: string, version: string): number {
  let hash = 0x811c9dc5;
  const input = `${installId}:${version}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 100;
}

export function isRolledOut(release: ReleaseEntry, installId: string): boolean {
  if (!Number.isFinite(release.rolloutPercent)) return false;
  if (release.rolloutPercent >= 100) return true;
  if (release.rolloutPercent <= 0) return false;
  return rolloutBucket(installId, release.version) < release.rolloutPercent;
}

/**
 * Highest release the installation may actually receive: right channel,
 * valid version, newer than what is installed, and inside the rollout.
 */
export function selectRelease(
  currentVersion: string,
  channel: UpdateChannel,
  installId: string,
  releases: readonly ReleaseEntry[],
): ReleaseEntry | null {
  if (!parseSemver(currentVersion)) return null;
  const candidates = releases
    .filter(
      (release) =>
        isUpdateChannel(release.channel) &&
        parseSemver(release.version) !== null &&
        channelAccepts(channel, release.channel) &&
        isNewerVersion(release.version, currentVersion) &&
        isRolledOut(release, installId),
    )
    .sort((left, right) => compareSemver(right.version, left.version));
  return candidates[0] ?? null;
}

export async function checkForUpdate(
  options: UpdateCheckOptions,
): Promise<UpdateCheckResult> {
  const base = {
    currentVersion: options.currentVersion,
    channel: options.channel,
  };
  if (!parseSemver(options.currentVersion)) {
    return {
      ...base,
      kind: "error",
      message: `The installed version (${options.currentVersion}) is not a semantic version.`,
    };
  }
  let fetched: ReleaseFetchResult;
  try {
    fetched = await options.fetchReleases();
  } catch (cause) {
    return {
      ...base,
      kind: "error",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }
  if (fetched.kind === "offline") {
    return {
      ...base,
      kind: "offline",
      message:
        fetched.message ??
        "The update service is unreachable. Check your connection and try again.",
    };
  }
  if (fetched.kind === "error") {
    return { ...base, kind: "error", message: fetched.message };
  }
  const release = selectRelease(
    options.currentVersion,
    options.channel,
    options.installId,
    fetched.releases,
  );
  return release
    ? { ...base, kind: "available", release }
    : { ...base, kind: "up-to-date" };
}

export type ManifestFetchResult =
  | { kind: "ok"; body: unknown }
  | { kind: "offline"; message?: string }
  | { kind: "error"; message: string };

export interface ManifestUpdateCheckOptions {
  currentVersion: string;
  channel: UpdateChannel;
  installId: string;
  /** Injected fetcher; tests pass a fake and no network is ever touched. */
  fetchManifest(): Promise<ManifestFetchResult>;
}

/**
 * Manifest-backed update check. The fetched feed is validated first (hashes,
 * sizes, signatures, channel, downgrade refusal), then handed to the same
 * channel/rollout/version policy as the plain release feed. Consent still
 * gates installation through `installUpdate`.
 */
export async function checkForUpdateFromManifest(
  options: ManifestUpdateCheckOptions,
): Promise<UpdateCheckResult> {
  const base = {
    currentVersion: options.currentVersion,
    channel: options.channel,
  };
  if (!parseSemver(options.currentVersion)) {
    return {
      ...base,
      kind: "error",
      message: `The installed version (${options.currentVersion}) is not a semantic version.`,
    };
  }
  let fetched: ManifestFetchResult;
  try {
    fetched = await options.fetchManifest();
  } catch (cause) {
    return {
      ...base,
      kind: "error",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }
  if (fetched.kind === "offline") {
    return {
      ...base,
      kind: "offline",
      message:
        fetched.message ??
        "The update service is unreachable. Check your connection and try again.",
    };
  }
  if (fetched.kind === "error") {
    return { ...base, kind: "error", message: fetched.message };
  }
  const validation = validateReleaseManifest(fetched.body, {
    currentVersion: options.currentVersion,
  });
  if (!validation.ok) {
    const detail = validation.issues
      .map((issue) => `${issue.field || "manifest"}: ${issue.message}`)
      .join("; ");
    return {
      ...base,
      kind: "error",
      message: `The release manifest was rejected: ${detail}`,
    };
  }
  const manifest = validation.manifest;
  if (!channelAccepts(options.channel, manifest.channel)) {
    return {
      ...base,
      kind: "error",
      message: `The release manifest targets the ${manifest.channel} channel, which a ${options.channel} installation does not accept.`,
    };
  }
  const release: ReleaseEntry = {
    version: manifest.version,
    channel: manifest.channel,
    rolloutPercent: 100,
    notes: manifest.notesUrl,
    manifest,
  };
  return checkForUpdate({
    currentVersion: options.currentVersion,
    channel: options.channel,
    installId: options.installId,
    fetchReleases: async () => ({ kind: "ok", releases: [release] }),
  });
}

export type UpdateConsent = "accepted" | "declined" | "pending";

export type InstallOutcome = "installed" | "declined" | "nothing-to-install";

/**
 * The only path to installation. A check result alone never installs, and a
 * pending or declined consent returns without calling the installer.
 */
export async function installUpdate(
  request: {
    release: ReleaseEntry | null;
    consent: UpdateConsent;
  },
  install: (release: ReleaseEntry) => Promise<void>,
): Promise<InstallOutcome> {
  if (!request.release) return "nothing-to-install";
  if (request.consent !== "accepted") return "declined";
  await install(request.release);
  return "installed";
}

export interface DownloadProgress {
  phase: "started" | "progress" | "finished";
  downloadedBytes: number;
  totalBytes: number | null;
}

/**
 * Deterministic download-progress fixture: feeds chunk sizes through the same
 * listener shape the native updater emits, with no timers or network.
 */
export function runDownloadFixture(
  chunks: readonly number[],
  listener: (progress: DownloadProgress) => void,
): DownloadProgress[] {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk, 0);
  const events: DownloadProgress[] = [
    { phase: "started", downloadedBytes: 0, totalBytes },
  ];
  let downloadedBytes = 0;
  for (const chunk of chunks) {
    downloadedBytes += chunk;
    events.push({ phase: "progress", downloadedBytes, totalBytes });
  }
  events.push({ phase: "finished", downloadedBytes, totalBytes });
  for (const event of events) listener(event);
  return events;
}

export function downloadPercent(progress: DownloadProgress): number | null {
  if (!progress.totalBytes) return null;
  return Math.min(
    100,
    Math.round((progress.downloadedBytes / progress.totalBytes) * 100),
  );
}

export type UpdateFailureKind = "offline" | "not-configured" | "error";

/** Honest failure copy for the Updates card; a failure is never "current". */
export function classifyUpdateError(error: unknown): {
  kind: UpdateFailureKind;
  message: string;
} {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof (error as { message: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error);
  if (code === "UPDATER_NOT_CONFIGURED") {
    return {
      kind: "not-configured",
      message: "This build does not configure a signed update channel.",
    };
  }
  if (
    code === "NOT_CONNECTED" ||
    code === "CONNECTION_LOST" ||
    code === "DISCONNECTED" ||
    code === "RESPONSE_TIMEOUT" ||
    /offline|network|fetch|unreachable|connection/i.test(message)
  ) {
    return {
      kind: "offline",
      message:
        "The update service is unreachable. Check your connection and try again.",
    };
  }
  return { kind: "error", message };
}
