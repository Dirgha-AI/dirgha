import { describe, expect, it, vi } from "vitest";

import {
  type ReleaseEntry,
  channelAccepts,
  checkForUpdate,
  checkForUpdateFromManifest,
  classifyUpdateError,
  downloadPercent,
  installUpdate,
  isRolledOut,
  rolloutBucket,
  runDownloadFixture,
  selectRelease,
} from "./updateChannel";

function release(overrides: Partial<ReleaseEntry> = {}): ReleaseEntry {
  return {
    version: "1.3.0",
    channel: "stable",
    rolloutPercent: 100,
    notes: null,
    ...overrides,
  };
}

describe("update channel", () => {
  it("lets stable see only stable and beta see both", () => {
    expect(channelAccepts("stable", "stable")).toBe(true);
    expect(channelAccepts("stable", "beta")).toBe(false);
    expect(channelAccepts("beta", "stable")).toBe(true);
    expect(channelAccepts("beta", "beta")).toBe(true);
  });

  it("buckets an installation deterministically", () => {
    const first = rolloutBucket("install-1", "1.3.0");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(100);
    expect(rolloutBucket("install-1", "1.3.0")).toBe(first);
    expect(rolloutBucket("install-1", "1.4.0")).not.toBe(first);
  });

  it("honours rollout bounds and hides a release outside its bucket", () => {
    expect(isRolledOut(release({ rolloutPercent: 100 }), "id")).toBe(true);
    expect(isRolledOut(release({ rolloutPercent: 0 }), "id")).toBe(false);
    const excluded = Array.from({ length: 200 }, (_, index) => `id-${index}`).find(
      (id) => !isRolledOut(release({ rolloutPercent: 50 }), id),
    );
    const included = Array.from({ length: 200 }, (_, index) => `id-${index}`).find(
      (id) => isRolledOut(release({ rolloutPercent: 50 }), id),
    );
    expect(excluded).toBeDefined();
    expect(included).toBeDefined();
  });

  it("selects the highest eligible release, ignoring older, equal and wrong-channel ones", () => {
    const releases = [
      release({ version: "1.2.3" }),
      release({ version: "1.4.0" }),
      release({ version: "1.5.0", channel: "beta" }),
      release({ version: "1.3.5" }),
      release({ version: "garbage" }),
    ];
    expect(selectRelease("1.2.3", "stable", "id", releases)?.version).toBe(
      "1.4.0",
    );
    expect(selectRelease("1.2.3", "beta", "id", releases)?.version).toBe(
      "1.5.0",
    );
    expect(selectRelease("9.0.0", "beta", "id", releases)).toBeNull();
  });

  it("prefers a newer prerelease on the beta channel", () => {
    expect(
      selectRelease("1.2.3", "beta", "id", [
        release({ version: "1.2.4" }),
        release({ version: "1.3.0-beta.1", channel: "beta" }),
      ])?.version,
    ).toBe("1.3.0-beta.1");
  });

  it("reports an available update from an injected fetch", async () => {
    const fetchReleases = vi.fn(async () => ({
      kind: "ok" as const,
      releases: [release({ version: "1.3.0" })],
    }));
    const result = await checkForUpdate({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchReleases,
    });
    expect(result.kind).toBe("available");
    if (result.kind === "available") expect(result.release.version).toBe("1.3.0");
    expect(fetchReleases).toHaveBeenCalledTimes(1);
  });

  it("reports up to date without inventing a release", async () => {
    const result = await checkForUpdate({
      currentVersion: "1.4.0",
      channel: "stable",
      installId: "install-1",
      fetchReleases: async () => ({ kind: "ok", releases: [release()] }),
    });
    expect(result.kind).toBe("up-to-date");
  });

  it("surfaces offline and error states honestly", async () => {
    const offline = await checkForUpdate({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "id",
      fetchReleases: async () => ({ kind: "offline" }),
    });
    expect(offline.kind).toBe("offline");
    if (offline.kind === "offline") expect(offline.message).toMatch(/unreachable/i);

    const failed = await checkForUpdate({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "id",
      fetchReleases: async () => ({ kind: "error", message: "bad signature" }),
    });
    expect(failed.kind).toBe("error");
    if (failed.kind === "error") expect(failed.message).toBe("bad signature");

    const thrown = await checkForUpdate({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "id",
      fetchReleases: async () => {
        throw new Error("socket closed");
      },
    });
    expect(thrown.kind).toBe("error");
    if (thrown.kind === "error") expect(thrown.message).toBe("socket closed");
  });

  it("refuses to compare an unparseable installed version", async () => {
    const fetchReleases = vi.fn(async () => ({ kind: "ok" as const, releases: [] }));
    const result = await checkForUpdate({
      currentVersion: "dev-build",
      channel: "stable",
      installId: "id",
      fetchReleases,
    });
    expect(result.kind).toBe("error");
    expect(fetchReleases).not.toHaveBeenCalled();
  });

  it("installs only with explicit consent", async () => {
    const install = vi.fn(async () => undefined);
    const update = release();

    expect(
      await installUpdate({ release: update, consent: "pending" }, install),
    ).toBe("declined");
    expect(
      await installUpdate({ release: update, consent: "declined" }, install),
    ).toBe("declined");
    expect(install).not.toHaveBeenCalled();

    expect(
      await installUpdate({ release: update, consent: "accepted" }, install),
    ).toBe("installed");
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(update);

    expect(
      await installUpdate({ release: null, consent: "accepted" }, install),
    ).toBe("nothing-to-install");
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("reports download progress from a deterministic fixture", () => {
    const seen: string[] = [];
    const events = runDownloadFixture([100, 250, 650], (progress) => {
      seen.push(`${progress.phase}:${progress.downloadedBytes}`);
    });
    expect(events.map((event) => event.phase)).toEqual([
      "started",
      "progress",
      "progress",
      "progress",
      "finished",
    ]);
    expect(events.at(-1)).toEqual({
      phase: "finished",
      downloadedBytes: 1000,
      totalBytes: 1000,
    });
    expect(seen).toEqual([
      "started:0",
      "progress:100",
      "progress:350",
      "progress:1000",
      "finished:1000",
    ]);
    expect(downloadPercent(events[2]!)).toBe(35);
    expect(downloadPercent({ phase: "progress", downloadedBytes: 5, totalBytes: null })).toBeNull();
  });

  it("classifies update failures for honest UI copy", () => {
    expect(classifyUpdateError({ code: "NOT_CONNECTED", message: "x" }).kind).toBe(
      "offline",
    );
    expect(classifyUpdateError(new Error("network unreachable")).kind).toBe(
      "offline",
    );
    expect(
      classifyUpdateError({ code: "UPDATER_NOT_CONFIGURED", message: "x" }),
    ).toEqual({
      kind: "not-configured",
      message: "This build does not configure a signed update channel.",
    });
    expect(classifyUpdateError(new Error("signature mismatch"))).toEqual({
      kind: "error",
      message: "signature mismatch",
    });
    expect(classifyUpdateError({ message: "plain object" })).toEqual({
      kind: "error",
      message: "plain object",
    });
  });
});

function manifestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    version: "1.3.0",
    channel: "stable",
    minSupportedVersion: "1.0.0",
    notesUrl: "https://dirgha.ai/releases/desktop-v1.3.0",
    platforms: {
      "linux-x64": {
        url: "https://downloads.dirgha.ai/1.3.0/Dirgha_1.3.0_amd64.AppImage",
        sha256: "b".repeat(64),
        size: 4_096,
        signature: "c2lnbmF0dXJlLXRlc3QtMTIzNDU2Nzg5MA==",
      },
    },
    ...overrides,
  };
}

describe("manifest-backed update check", () => {
  it("offers a valid manifest release through the channel policy", async () => {
    const result = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: manifestBody() }),
    });
    expect(result.kind).toBe("available");
    if (result.kind === "available") {
      expect(result.release.version).toBe("1.3.0");
      expect(result.release.manifest?.platforms["linux-x64"]?.sha256).toBe(
        "b".repeat(64),
      );
    }
  });

  it("reports up to date when the manifest is not newer", async () => {
    const result = await checkForUpdateFromManifest({
      currentVersion: "1.3.0",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: manifestBody() }),
    });
    expect(result.kind).toBe("up-to-date");
  });

  it("refuses invalid manifests without offering a release", async () => {
    const missingHash = manifestBody({
      platforms: {
        "linux-x64": {
          url: "https://downloads.dirgha.ai/1.3.0/Dirgha_1.3.0_amd64.AppImage",
          size: 4_096,
          signature: "c2lnbmF0dXJlLXRlc3QtMTIzNDU2Nzg5MA==",
        },
      },
    });
    const result = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: missingHash }),
    });
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toMatch(/sha256/i);
  });

  it("refuses a manifest version older than the installation", async () => {
    const result = await checkForUpdateFromManifest({
      currentVersion: "1.4.0",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () =>
        ({ kind: "ok", body: manifestBody({ version: "1.3.0" }) }),
    });
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toMatch(/older/i);
  });

  it("refuses a beta manifest on a stable installation but allows beta to see stable", async () => {
    const betaManifest = manifestBody({ channel: "beta" });
    const stable = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: betaManifest }),
    });
    expect(stable.kind).toBe("error");
    if (stable.kind === "error") expect(stable.message).toMatch(/channel/i);

    const beta = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "beta",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: betaManifest }),
    });
    expect(beta.kind).toBe("available");

    const betaOnStable = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "beta",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: manifestBody() }),
    });
    expect(betaOnStable.kind).toBe("available");
  });

  it("surfaces offline and transport failures honestly", async () => {
    const offline = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "offline" }),
    });
    expect(offline.kind).toBe("offline");

    const thrown = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => {
        throw new Error("feed unavailable");
      },
    });
    expect(thrown.kind).toBe("error");
    if (thrown.kind === "error") expect(thrown.message).toBe("feed unavailable");
  });

  it("still requires explicit consent before installing a manifest release", async () => {
    const checked = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: manifestBody() }),
    });
    expect(checked.kind).toBe("available");
    if (checked.kind !== "available") return;
    const install = vi.fn(async () => undefined);
    expect(
      await installUpdate({ release: checked.release, consent: "pending" }, install),
    ).toBe("declined");
    expect(install).not.toHaveBeenCalled();
    expect(
      await installUpdate({ release: checked.release, consent: "accepted" }, install),
    ).toBe("installed");
    expect(install).toHaveBeenCalledWith(checked.release);
  });
});
