import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FLEET_RELEASE_SCHEMA,
  FLEET_RELEASE_SIGNATURE_SCHEME,
  FLEET_UPDATE_AGENT_SCHEMA,
  FLEET_UPDATE_CHANNEL_SCHEMA,
  FileUpdateChannel,
  FleetError,
  FleetUpdateAgent,
  createFleetUpdateState,
  loadFleetUpdateState,
  saveFleetUpdateState,
  sealFleetRelease,
  validateFleetUpdateChannelIndex,
  type FleetErrorCode,
  type FleetReleaseManifest,
  type FleetUpdateAgentOptions,
  type FleetUpdateState,
  type SealedFleetRelease,
  type UpdateChannel,
} from "../src/index.js";

const NOW = "2026-12-16T00:00:00.000Z";
const LATER = "2026-12-17T01:02:03.000Z";
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAfTpXg0XAsCv4esHYITaxXvTRMHjOFTippcdcOPfDyM=
-----END PUBLIC KEY-----
`;
const OTHER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAJbYeS8E9uqKXmORQmGA/vjs4xWPB1NemFhcir9VTDGc=
-----END PUBLIC KEY-----
`;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-fleet-transport-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectFleetError(action: () => unknown, code: FleetErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(FleetError);
    expect((error as FleetError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

async function expectRejects(action: () => Promise<unknown>, code: FleetErrorCode): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(FleetError);
    expect((error as FleetError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

function release(version: string, overrides: Partial<FleetReleaseManifest> = {}): FleetReleaseManifest {
  return {
    schema: FLEET_RELEASE_SCHEMA,
    release_id: `release-${version}`,
    version,
    created_at: NOW,
    members: [
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: version },
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.0.0", to_version: version },
    ],
    artifact_sha256: "a".repeat(64),
    ...overrides,
  };
}

interface IndexEntry {
  release_id: string;
  version: string;
  file: string;
}

function indexFor(entries: IndexEntry[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: FLEET_UPDATE_CHANNEL_SCHEMA, channel_id: "channel-1", releases: entries, ...overrides };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function writeRelease(dir: string, file: string, sealed: SealedFleetRelease): void {
  writeJson(join(dir, file), sealed);
}

function writeIndex(dir: string, index: unknown): void {
  writeJson(join(dir, "index.json"), index);
}

/** Seal and publish releases with a matching index. Returns the index entries. */
function publish(dir: string, manifests: FleetReleaseManifest[]): IndexEntry[] {
  const entries = manifests.map((manifest) => {
    const file = `${manifest.release_id}.json`;
    writeRelease(dir, file, sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "fleet-transport-key" }));
    return { release_id: manifest.release_id, version: manifest.version, file };
  });
  writeIndex(dir, indexFor(entries));
  return entries;
}

function publishedChannel(dir: string, versions: string[]): FileUpdateChannel {
  publish(
    dir,
    versions.map((version) => release(version)),
  );
  return new FileUpdateChannel({ directory: dir });
}

function baseState(version = "1.1.0"): FleetUpdateState {
  return createFleetUpdateState(
    [
      { member_id: "member-b", workcell_id: "workcell-b", version, release_id: `release-${version}`, applied_at: NOW },
      { member_id: "member-a", workcell_id: "workcell-a", version, release_id: `release-${version}`, applied_at: NOW },
    ],
    { state_id: "fleet-state-1", updated_at: NOW },
  );
}

function writeState(dir: string, state: FleetUpdateState): string {
  const path = join(dir, "fleet-state.json");
  saveFleetUpdateState(path, state);
  return path;
}

function createAgent(
  options: Partial<FleetUpdateAgentOptions> & { channel: UpdateChannel; statePath: string },
): FleetUpdateAgent {
  return new FleetUpdateAgent({ publicKey: PUBLIC_KEY, now: () => new Date(LATER), ...options });
}

function stubChannel(overrides: Partial<UpdateChannel> = {}): UpdateChannel {
  return {
    channel_id: "stub-channel",
    list: async () => [],
    fetch: async (release_id: string) => {
      throw new Error(`unknown release ${release_id}`);
    },
    ...overrides,
  };
}

describe("file update channel", () => {
  it("lists releases in semver-descending order regardless of index order", async () => {
    const dir = tempDir();
    const channel = publishedChannel(dir, ["1.1.0", "1.3.0", "1.2.0-rc.1", "1.2.0"]);
    const entries = await channel.list();
    expect(entries.map((entry) => entry.version)).toEqual(["1.3.0", "1.2.0", "1.2.0-rc.1", "1.1.0"]);
    expect(entries.every((entry) => entry.release_id === `release-${entry.version}`)).toBe(true);
    expect(channel.channel_id).toBe("channel-1");
  });

  it("dates each entry from its sealed manifest created_at", async () => {
    const dir = tempDir();
    publish(dir, [release("1.0.0", { created_at: NOW }), release("1.1.0", { created_at: LATER })]);
    const entries = await new FileUpdateChannel({ directory: dir }).list();
    expect(entries.find((entry) => entry.version === "1.0.0")?.published_at).toBe(NOW);
    expect(entries.find((entry) => entry.version === "1.1.0")?.published_at).toBe(LATER);
  });

  it("fetches a sealed release by ID", async () => {
    const dir = tempDir();
    const manifest = release("1.2.0");
    publish(dir, [manifest]);
    const sealed = await new FileUpdateChannel({ directory: dir }).fetch(manifest.release_id);
    expect(sealed.manifest).toEqual(manifest);
    expect(sealed.scheme).toBe(FLEET_RELEASE_SIGNATURE_SCHEME);
    expect(sealed.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
  });

  it("refuses an unknown release ID", async () => {
    const channel = publishedChannel(tempDir(), ["1.0.0"]);
    await expectRejects(() => channel.fetch("release-9.9.9"), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses a release file that is missing", async () => {
    const dir = tempDir();
    writeIndex(dir, indexFor([{ release_id: "release-1.0.0", version: "1.0.0", file: "missing.json" }]));
    const channel = new FileUpdateChannel({ directory: dir });
    await expectRejects(() => channel.fetch("release-1.0.0"), "UPDATE_CHANNEL_IO");
  });

  it("refuses release files that are not JSON or not sealed envelopes", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad.json"), "{ not json", "utf8");
    writeJson(join(dir, "plain.json"), { manifest: release("1.0.0") });
    writeIndex(
      dir,
      indexFor([
        { release_id: "release-1.0.0", version: "1.0.0", file: "bad.json" },
        { release_id: "release-1.0.1", version: "1.0.1", file: "plain.json" },
      ]),
    );
    const channel = new FileUpdateChannel({ directory: dir });
    await expectRejects(() => channel.fetch("release-1.0.0"), "INVALID_UPDATE_CHANNEL");
    await expectRejects(() => channel.fetch("release-1.0.1"), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses a sealed manifest that disagrees with its index entry", async () => {
    const dir = tempDir();
    const manifest = release("1.0.0");
    writeRelease(dir, "release.json", sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "fleet-transport-key" }));
    writeIndex(dir, indexFor([{ release_id: manifest.release_id, version: "1.2.0", file: "release.json" }]));
    const channel = new FileUpdateChannel({ directory: dir });
    await expectRejects(() => channel.fetch(manifest.release_id), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses a missing or non-JSON index", () => {
    const empty = tempDir();
    expectFleetError(() => new FileUpdateChannel({ directory: empty }), "UPDATE_CHANNEL_IO");

    const corrupt = tempDir();
    writeFileSync(join(corrupt, "index.json"), "{ not json", "utf8");
    expectFleetError(() => new FileUpdateChannel({ directory: corrupt }), "INVALID_UPDATE_CHANNEL");
  });

  it("validates the index schema, channel ID and release shape", () => {
    expect(validateFleetUpdateChannelIndex(null)).toEqual(["fleet update channel index must be an object"]);
    expect(validateFleetUpdateChannelIndex(indexFor([], { schema: "dirgha.lab.fleet-update-channel/2" }))).toContain(
      `schema must be ${FLEET_UPDATE_CHANNEL_SCHEMA}`,
    );
    expect(validateFleetUpdateChannelIndex(indexFor([], { channel_id: "" }))).toContain(
      "channel_id must be a non-empty string",
    );
    expect(
      validateFleetUpdateChannelIndex(indexFor([{ release_id: "", version: "1.0", file: "" }])),
    ).toEqual(
      expect.arrayContaining([
        "releases[0].release_id must be a non-empty string",
        "releases[0].version must be strict semver",
        "releases[0].file must be a non-empty string",
      ]),
    );
    expect(validateFleetUpdateChannelIndex(indexFor([], { releases: "nope" }))).toContain("releases must be an array");

    const dir = tempDir();
    writeIndex(dir, indexFor([], { channel_id: "" }));
    expectFleetError(() => new FileUpdateChannel({ directory: dir }), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses duplicate release IDs", () => {
    const entries: IndexEntry[] = [
      { release_id: "release-1.0.0", version: "1.0.0", file: "a.json" },
      { release_id: "release-1.0.0", version: "1.0.1", file: "b.json" },
    ];
    expect(validateFleetUpdateChannelIndex(indexFor(entries))).toContain("release IDs must be unique");

    const dir = tempDir();
    writeIndex(dir, indexFor(entries));
    expectFleetError(() => new FileUpdateChannel({ directory: dir }), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses release file paths that escape the channel directory", () => {
    const dir = tempDir();
    expect(validateFleetUpdateChannelIndex(indexFor([{ release_id: "release-1", version: "1.0.0", file: "../outside.json" }]), dir)).toContain(
      "releases[0].file must stay inside the channel directory",
    );
    expect(validateFleetUpdateChannelIndex(indexFor([{ release_id: "release-1", version: "1.0.0", file: join(dir, "inside.json") }]), dir)).toContain(
      "releases[0].file must be a relative path inside the channel directory",
    );

    writeIndex(dir, indexFor([{ release_id: "release-1", version: "1.0.0", file: "../outside.json" }]));
    expectFleetError(() => new FileUpdateChannel({ directory: dir }), "INVALID_UPDATE_CHANNEL");
  });

  it("refuses an index release with an invalid semver version", () => {
    const dir = tempDir();
    writeIndex(dir, indexFor([{ release_id: "release-1", version: "1.0", file: "release.json" }]));
    expectFleetError(() => new FileUpdateChannel({ directory: dir }), "INVALID_UPDATE_CHANNEL");
  });

  it("lists nothing for an empty channel", async () => {
    const dir = tempDir();
    writeIndex(dir, indexFor([]));
    expect(await new FileUpdateChannel({ directory: dir }).list()).toEqual([]);
  });
});

describe("fleet update agent", () => {
  it("applies the highest semver release and persists the new state", async () => {
    const channel = publishedChannel(tempDir(), ["1.1.0", "1.3.0", "1.2.0"]);
    const stateDir = tempDir();
    const statePath = writeState(stateDir, baseState("1.1.0"));

    const report = await createAgent({ channel, statePath, healthCheck: () => true }).poll();
    expect(report).toEqual({
      schema: FLEET_UPDATE_AGENT_SCHEMA,
      ok: true,
      action: "applied",
      release_id: "release-1.3.0",
      from_versions: { "member-a": "1.1.0", "member-b": "1.1.0" },
      to_versions: { "member-a": "1.3.0", "member-b": "1.3.0" },
    });

    const persisted = loadFleetUpdateState(statePath);
    expect(persisted.members.map((member) => member.version)).toEqual(["1.3.0", "1.3.0"]);
    expect(persisted.members.map((member) => member.release_id)).toEqual(["release-1.3.0", "release-1.3.0"]);
    expect(persisted.members.map((member) => member.applied_at)).toEqual([LATER, LATER]);
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
  });

  it("creates the state file when none exists", async () => {
    const channel = publishedChannel(tempDir(), ["1.0.0"]);
    const statePath = join(tempDir(), "fleet-state.json");
    const report = await createAgent({ channel, statePath }).poll();
    expect(report.action).toBe("applied");
    expect(loadFleetUpdateState(statePath).members.map((member) => member.version)).toEqual(["1.0.0", "1.0.0"]);
  });

  it("is idempotent: a second poll is a no-op and does not rewrite the state", async () => {
    const channel = publishedChannel(tempDir(), ["1.1.0", "1.2.0"]);
    const statePath = writeState(tempDir(), baseState("1.1.0"));
    const agent = createAgent({ channel, statePath });

    expect((await agent.poll()).action).toBe("applied");
    const before = readFileSync(statePath);
    const second = await agent.poll();

    expect(second).toMatchObject({
      schema: FLEET_UPDATE_AGENT_SCHEMA,
      ok: true,
      action: "noop",
      release_id: "release-1.2.0",
    });
    expect(readFileSync(statePath).equals(before)).toBe(true);
  });

  it("refuses a downgrade and leaves the state untouched", async () => {
    const channel = publishedChannel(tempDir(), ["1.2.0"]);
    const stateDir = tempDir();
    const statePath = writeState(stateDir, baseState("2.0.0"));
    const before = readFileSync(statePath);

    const report = await createAgent({ channel, statePath }).poll();
    expect(report.ok).toBe(false);
    expect(report.action).toBe("refused");
    expect(report.release_id).toBe("release-1.2.0");
    expect(report.reason).toContain("downgrade refused");
    expect(readFileSync(statePath).equals(before)).toBe(true);
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
  });

  it("refuses a tampered signature without changing state", async () => {
    const dir = tempDir();
    const manifest = release("1.2.0");
    const sealed = sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "fleet-transport-key" });
    const chars = sealed.signature.split("");
    chars[10] = chars[10] === "A" ? "B" : "A";
    writeRelease(dir, "release.json", { ...sealed, signature: chars.join("") });
    writeIndex(dir, indexFor([{ release_id: manifest.release_id, version: manifest.version, file: "release.json" }]));

    const stateDir = tempDir();
    const statePath = writeState(stateDir, baseState("1.1.0"));
    const before = readFileSync(statePath);

    const report = await createAgent({ channel: new FileUpdateChannel({ directory: dir }), statePath }).poll();
    expect(report.action).toBe("refused");
    expect(report.reason).toContain("failed verification");
    expect(readFileSync(statePath).equals(before)).toBe(true);
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
  });

  it("refuses a tampered manifest without changing state", async () => {
    const dir = tempDir();
    const manifest = release("1.2.0");
    const sealed = sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "fleet-transport-key" });
    const tampered = {
      ...sealed,
      manifest: {
        ...sealed.manifest,
        members: sealed.manifest.members.map((member) => ({ ...member, to_version: "9.9.9" })),
      },
    };
    writeRelease(dir, "release.json", tampered);
    writeIndex(dir, indexFor([{ release_id: manifest.release_id, version: manifest.version, file: "release.json" }]));

    const stateDir = tempDir();
    const statePath = writeState(stateDir, baseState("1.1.0"));
    const before = readFileSync(statePath);

    const report = await createAgent({ channel: new FileUpdateChannel({ directory: dir }), statePath }).poll();
    expect(report.action).toBe("refused");
    expect(report.reason).toContain("failed verification");
    expect(readFileSync(statePath).equals(before)).toBe(true);
  });

  it("refuses a release sealed with another key", async () => {
    const channel = publishedChannel(tempDir(), ["1.2.0"]);
    const statePath = writeState(tempDir(), baseState("1.1.0"));
    const report = await createAgent({ channel, statePath, publicKey: OTHER_PUBLIC_KEY }).poll();
    expect(report.action).toBe("refused");
    expect(report.reason).toContain("failed verification");
  });

  it("rolls back when the health check returns false", async () => {
    const channel = publishedChannel(tempDir(), ["1.1.0", "1.2.0"]);
    const stateDir = tempDir();
    const original = baseState("1.1.0");
    const statePath = writeState(stateDir, original);

    const report = await createAgent({ channel, statePath, healthCheck: () => false }).poll();
    expect(report.ok).toBe(false);
    expect(report.action).toBe("rolled_back");
    expect(report.release_id).toBe("release-1.2.0");
    expect(report.reason).toContain("health check failed");
    expect(loadFleetUpdateState(statePath)).toEqual(original);
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
  });

  it("rolls back when the health check throws", async () => {
    const channel = publishedChannel(tempDir(), ["1.1.0", "1.2.0"]);
    const stateDir = tempDir();
    const original = baseState("1.1.0");
    const statePath = writeState(stateDir, original);

    const report = await createAgent({
      channel,
      statePath,
      healthCheck: () => {
        throw new Error("sensor offline");
      },
    }).poll();
    expect(report.action).toBe("rolled_back");
    expect(report.reason).toContain("sensor offline");
    expect(loadFleetUpdateState(statePath)).toEqual(original);
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
  });

  it("removes a newly created state file when rolling back with no previous state", async () => {
    const channel = publishedChannel(tempDir(), ["1.0.0"]);
    const stateDir = tempDir();
    const statePath = join(stateDir, "fleet-state.json");

    const report = await createAgent({ channel, statePath, healthCheck: () => false }).poll();
    expect(report.action).toBe("rolled_back");
    expect(existsSync(statePath)).toBe(false);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("runs the health check against the newly applied state", async () => {
    const channel = publishedChannel(tempDir(), ["1.1.0", "1.2.0"]);
    const statePath = writeState(tempDir(), baseState("1.1.0"));
    let checked: FleetUpdateState | undefined;

    const report = await createAgent({
      channel,
      statePath,
      healthCheck: (state) => {
        checked = state;
        return true;
      },
    }).poll();
    expect(report.action).toBe("applied");
    expect(checked?.members.map((member) => member.version)).toEqual(["1.2.0", "1.2.0"]);
  });

  it("cleans up the backup after a successful apply", async () => {
    const channel = publishedChannel(tempDir(), ["1.2.0"]);
    const stateDir = tempDir();
    const statePath = writeState(stateDir, baseState("1.1.0"));
    await createAgent({ channel, statePath }).poll();
    expect(readdirSync(stateDir)).toEqual(["fleet-state.json"]);
    expect(existsSync(`${statePath}.backup`)).toBe(false);
  });

  it("no-ops on an empty channel without creating a state file", async () => {
    const dir = tempDir();
    writeIndex(dir, indexFor([]));
    const statePath = join(tempDir(), "fleet-state.json");

    const report = await createAgent({ channel: new FileUpdateChannel({ directory: dir }), statePath }).poll();
    expect(report).toMatchObject({ schema: FLEET_UPDATE_AGENT_SCHEMA, ok: true, action: "noop" });
    expect(report.release_id).toBeUndefined();
    expect(existsSync(statePath)).toBe(false);
  });

  it("refuses when the channel cannot list releases", async () => {
    const channel = stubChannel({
      list: async () => {
        throw new Error("channel offline");
      },
    });
    const report = await createAgent({ channel, statePath: join(tempDir(), "fleet-state.json") }).poll();
    expect(report.ok).toBe(false);
    expect(report.action).toBe("refused");
    expect(report.reason).toContain("channel offline");
  });

  it("refuses to run against a corrupt state file and leaves it untouched", async () => {
    const channel = publishedChannel(tempDir(), ["1.2.0"]);
    const statePath = join(tempDir(), "fleet-state.json");
    writeFileSync(statePath, "{ not json", "utf8");
    const before = readFileSync(statePath);

    const report = await createAgent({ channel, statePath }).poll();
    expect(report.action).toBe("refused");
    expect(report.reason).toContain("failed to load update state");
    expect(readFileSync(statePath).equals(before)).toBe(true);
  });

  it("validates constructor options", () => {
    const channel = publishedChannel(tempDir(), ["1.0.0"]);
    const statePath = join(tempDir(), "fleet-state.json");
    expectFleetError(() => createAgent({ channel, statePath, hmacKey: "" }), "INVALID_INPUT");
    expectFleetError(() => new FleetUpdateAgent({ channel, statePath }), "INVALID_INPUT");
    expectFleetError(() => createAgent({ channel, statePath: "" }), "INVALID_INPUT");
    expectFleetError(
      () => createAgent({ channel: { channel_id: "", list: async () => [], fetch: async () => { throw new Error("x"); } }, statePath }),
      "INVALID_INPUT",
    );
    expectFleetError(() => createAgent({ channel, statePath, healthCheck: "nope" as never }), "INVALID_INPUT");
    expectFleetError(() => createAgent({ channel, statePath, now: "nope" as never }), "INVALID_INPUT");
  });
});
