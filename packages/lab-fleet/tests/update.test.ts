import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT,
  FLEET_RELEASE_SCHEMA,
  FLEET_ROLLBACK_SCHEMA,
  FLEET_UPDATE_REPORT_SCHEMA,
  FLEET_UPDATE_STATE_SCHEMA,
  FleetError,
  applyFleetRelease,
  createFleetUpdateState,
  loadFleetUpdateState,
  planRollback,
  restoreFleetUpdateState,
  rollbackFleetRelease,
  saveFleetUpdateState,
  sealFleetRelease,
  validateFleetRollbackPlan,
  validateFleetUpdateState,
  type FleetErrorCode,
  type FleetReleaseManifest,
  type FleetRollbackPlan,
  type FleetUpdateState,
  type FleetUpdateStateMember,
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
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-fleet-update-"));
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

function stateMember(overrides: Partial<FleetUpdateStateMember> = {}): FleetUpdateStateMember {
  return {
    member_id: "member-a",
    workcell_id: "workcell-a",
    version: "1.1.0",
    release_id: "release-1",
    applied_at: NOW,
    ...overrides,
  };
}

function state(...members: FleetUpdateStateMember[]): FleetUpdateState {
  return createFleetUpdateState(members, { state_id: "fleet-state-1", updated_at: NOW });
}

function baseState(): FleetUpdateState {
  return state(
    stateMember(),
    stateMember({ member_id: "member-b", workcell_id: "workcell-b" }),
  );
}

function release(overrides: Partial<FleetReleaseManifest> = {}): FleetReleaseManifest {
  return {
    schema: FLEET_RELEASE_SCHEMA,
    release_id: "release-2",
    version: "1.2.0",
    created_at: NOW,
    members: [
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.1.0", to_version: "1.2.0" },
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.1.0", to_version: "1.2.0" },
    ],
    artifact_sha256: "a".repeat(64),
    ...overrides,
  };
}

function previousRelease(overrides: Partial<FleetReleaseManifest> = {}): FleetReleaseManifest {
  return release({
    release_id: "release-1",
    version: "1.1.0",
    members: [
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: "1.1.0" },
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.0.0", to_version: "1.1.0" },
    ],
    ...overrides,
  });
}

function sealedRelease(manifest: FleetReleaseManifest = release()) {
  return sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "fleet-update-key" });
}

describe("fleet update state", () => {
  it("creates a schema-valid state with sorted members and deterministic defaults", () => {
    const created = createFleetUpdateState([
      stateMember({ member_id: "member-b", workcell_id: "workcell-b" }),
      stateMember(),
    ]);
    expect(created.schema).toBe(FLEET_UPDATE_STATE_SCHEMA);
    expect(created.updated_at).toBe(DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT);
    expect(created.members.map((member) => member.member_id)).toEqual(["member-a", "member-b"]);
    expect(created.state_id).toMatch(/^fleet-update-[a-f0-9]{64}$/);
    expect(validateFleetUpdateState(created)).toEqual([]);
  });

  it("validates the state structure, every member and uniqueness", () => {
    const base = baseState();
    expect(validateFleetUpdateState({ ...base, schema: "dirgha.lab.fleet-update-state/2" })).toContain(
      `schema must be ${FLEET_UPDATE_STATE_SCHEMA}`,
    );
    expect(validateFleetUpdateState({ ...base, state_id: "" })).toContain("state_id must be a non-empty string");
    expect(validateFleetUpdateState({ ...base, updated_at: "not-a-date" })).toContain("updated_at must be an ISO timestamp");

    const malformed = validateFleetUpdateState({
      ...base,
      members: [stateMember({ version: "1.0", release_id: "", applied_at: "yesterday" })],
    });
    expect(malformed).toContain("members[0].version must be strict semver");
    expect(malformed).toContain("members[0].release_id must be a non-empty string");
    expect(malformed).toContain("members[0].applied_at must be an ISO timestamp");

    expect(validateFleetUpdateState({ ...base, members: [stateMember(), stateMember({ workcell_id: "workcell-b" })] })).toContain(
      "member IDs must be unique",
    );
    expect(validateFleetUpdateState({ ...base, members: [stateMember(), stateMember({ member_id: "member-b" })] })).toContain(
      "workcell IDs must be unique",
    );
  });

  it("rejects non-objects and a non-array members field", () => {
    expect(validateFleetUpdateState(null)).toEqual(["fleet update state must be an object"]);
    expect(validateFleetUpdateState({ ...baseState(), members: "nope" })).toContain("members must be an array");
    expect(validateFleetUpdateState({ ...baseState(), members: [null] })).toContain("members[0] must be an object");
  });

  it("refuses to create a state from invalid members", () => {
    expectFleetError(() => createFleetUpdateState([stateMember({ version: "1.0" })]), "INVALID_UPDATE_STATE");
    expectFleetError(
      () => createFleetUpdateState([stateMember(), stateMember({ workcell_id: "workcell-b" })]),
      "INVALID_UPDATE_STATE",
    );
  });

  it("saves and loads a state round trip", () => {
    const path = join(tempDir(), "fleet-state.json");
    const original = baseState();
    saveFleetUpdateState(path, original);
    expect(loadFleetUpdateState(path)).toEqual(original);
  });

  it("load refuses corrupt JSON", () => {
    const path = join(tempDir(), "fleet-state.json");
    writeFileSync(path, "{ this is not json", "utf8");
    expectFleetError(() => loadFleetUpdateState(path), "INVALID_UPDATE_STATE");
  });

  it("load refuses a structurally invalid state", () => {
    const path = join(tempDir(), "fleet-state.json");
    writeFileSync(path, JSON.stringify({ ...baseState(), schema: "dirgha.lab.fleet-update-state/9" }), "utf8");
    expectFleetError(() => loadFleetUpdateState(path), "INVALID_UPDATE_STATE");
  });

  it("load reports IO errors for a missing file", () => {
    expectFleetError(() => loadFleetUpdateState(join(tempDir(), "missing.json")), "UPDATE_STATE_IO");
  });

  it("saves atomically and leaves no temp files behind", () => {
    const dir = tempDir();
    const path = join(dir, "fleet-state.json");
    saveFleetUpdateState(path, baseState());
    const updated = state(stateMember({ version: "1.2.0", release_id: "release-2", applied_at: LATER }));
    saveFleetUpdateState(path, updated);

    expect(readdirSync(dir)).toEqual(["fleet-state.json"]);
    expect(loadFleetUpdateState(path)).toEqual(updated);
  });

  it("refuses to save an invalid state without touching the existing file", () => {
    const path = join(tempDir(), "fleet-state.json");
    saveFleetUpdateState(path, baseState());
    const before = readFileSync(path);

    expectFleetError(() => saveFleetUpdateState(path, { ...baseState(), updated_at: "bad" }), "INVALID_UPDATE_STATE");
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("restores a backup atomically over the target", () => {
    const dir = tempDir();
    const target = join(dir, "fleet-state.json");
    const backup = join(dir, "fleet-state.backup.json");
    saveFleetUpdateState(target, baseState());
    const recovered = state(
      stateMember({ version: "1.0.0", release_id: "release-0" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b", version: "1.0.0", release_id: "release-0" }),
    );
    saveFleetUpdateState(backup, recovered);

    expect(restoreFleetUpdateState(backup, target)).toEqual(recovered);
    expect(loadFleetUpdateState(target)).toEqual(recovered);
    expect(readdirSync(dir).sort()).toEqual(["fleet-state.backup.json", "fleet-state.json"]);
  });

  it("refuses a corrupt backup and leaves the target untouched", () => {
    const dir = tempDir();
    const target = join(dir, "fleet-state.json");
    const backup = join(dir, "fleet-state.backup.json");
    saveFleetUpdateState(target, baseState());
    writeFileSync(backup, "corrupt backup", "utf8");
    const before = readFileSync(target);

    expectFleetError(() => restoreFleetUpdateState(backup, target), "INVALID_UPDATE_STATE");
    expect(readFileSync(target).equals(before)).toBe(true);
  });

  it("refuses an invalid-state backup and leaves the target untouched", () => {
    const dir = tempDir();
    const target = join(dir, "fleet-state.json");
    const backup = join(dir, "fleet-state.backup.json");
    saveFleetUpdateState(target, baseState());
    writeFileSync(backup, JSON.stringify({ schema: FLEET_UPDATE_STATE_SCHEMA, state_id: "x", updated_at: NOW, members: [{}] }), "utf8");
    const before = readFileSync(target);

    expectFleetError(() => restoreFleetUpdateState(backup, target), "INVALID_UPDATE_STATE");
    expect(readFileSync(target).equals(before)).toBe(true);
  });
});

describe("fleet release apply", () => {
  it("applies a sealed release and reports every member", () => {
    const original = baseState();
    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: original, appliedAt: LATER });

    expect(result.report).toEqual({
      schema: FLEET_UPDATE_REPORT_SCHEMA,
      ok: true,
      release_id: "release-2",
      action: "apply",
      applied: [
        { member_id: "member-a", from_version: "1.1.0", to_version: "1.2.0" },
        { member_id: "member-b", from_version: "1.1.0", to_version: "1.2.0" },
      ],
      refused: [],
    });
    expect(result.state.state_id).toBe("fleet-state-1");
    expect(result.state.updated_at).toBe(LATER);
    expect(result.state.members).toEqual([
      { member_id: "member-a", workcell_id: "workcell-a", version: "1.2.0", release_id: "release-2", applied_at: LATER },
      { member_id: "member-b", workcell_id: "workcell-b", version: "1.2.0", release_id: "release-2", applied_at: LATER },
    ]);
    expect(original.members[0]?.version).toBe("1.1.0");
  });

  it("adds a member that the state does not track yet", () => {
    const result = applyFleetRelease(sealedRelease(), {
      publicKey: PUBLIC_KEY,
      state: state(stateMember()),
      appliedAt: LATER,
    });
    expect(result.report.ok).toBe(true);
    expect(result.state.members.map((member) => member.member_id)).toEqual(["member-a", "member-b"]);
    expect(result.report.applied).toContainEqual({ member_id: "member-b", from_version: "1.1.0", to_version: "1.2.0" });
    expect(result.state.members.find((member) => member.member_id === "member-b")).toMatchObject({
      workcell_id: "workcell-b",
      version: "1.2.0",
      release_id: "release-2",
      applied_at: LATER,
    });
  });

  it("refuses a per-member downgrade and fails closed with no partial write", () => {
    // member-a is ahead of the release (refused), member-b would be upgraded.
    const original = state(
      stateMember({ version: "2.0.0" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b" }),
    );
    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: original, appliedAt: LATER });

    expect(result.report.ok).toBe(false);
    expect(result.report.applied).toEqual([]);
    expect(result.report.refused).toHaveLength(1);
    expect(result.report.refused[0]).toMatchObject({ member_id: "member-a" });
    expect(result.report.refused[0]?.reason).toContain("downgrade refused: 2.0.0 -> 1.2.0");
    expect(result.state).toEqual(original);
    expect(result.state.members.find((member) => member.member_id === "member-b")?.version).toBe("1.1.0");
  });

  it("refuses a workcell mismatch for an existing member", () => {
    const original = state(
      stateMember({ workcell_id: "workcell-z" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b" }),
    );
    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused[0]?.reason).toContain("workcell mismatch");
    expect(result.state).toEqual(original);
  });

  it("refuses a new member whose workcell is already assigned", () => {
    const original = state(
      stateMember(),
      stateMember({ member_id: "member-x", workcell_id: "workcell-b" }),
    );
    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused).toContainEqual({
      member_id: "member-b",
      reason: "workcell workcell-b is already assigned to member member-x",
    });
    expect(result.state).toEqual(original);
  });

  it("rejects a tampered signature or manifest", () => {
    const sealed = sealedRelease();
    const chars = sealed.signature.split("");
    chars[10] = chars[10] === "A" ? "B" : "A";
    const badSignature = { ...sealed, signature: chars.join("") };
    expectFleetError(
      () => applyFleetRelease(badSignature, { publicKey: PUBLIC_KEY, state: baseState(), appliedAt: LATER }),
      "INVALID_RELEASE",
    );

    const tamperedManifest = {
      ...sealed,
      manifest: {
        ...sealed.manifest,
        members: sealed.manifest.members.map((member) => ({ ...member, to_version: "9.9.9" })),
      },
    };
    expectFleetError(
      () => applyFleetRelease(tamperedManifest, { publicKey: PUBLIC_KEY, state: baseState(), appliedAt: LATER }),
      "INVALID_RELEASE",
    );
  });

  it("rejects a release sealed with a different key", () => {
    expectFleetError(
      () => applyFleetRelease(sealedRelease(), { publicKey: OTHER_PUBLIC_KEY, state: baseState(), appliedAt: LATER }),
      "INVALID_RELEASE",
    );
  });

  it("rejects an invalid state or an invalid appliedAt", () => {
    expectFleetError(
      () => applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: { ...baseState(), updated_at: "bad" }, appliedAt: LATER }),
      "INVALID_UPDATE_STATE",
    );
    expectFleetError(
      () => applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: baseState(), appliedAt: "yesterday" }),
      "INVALID_INPUT",
    );
  });

  it("allows re-applying the same version", () => {
    const original = state(
      stateMember({ version: "1.2.0", release_id: "release-2" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b", version: "1.2.0", release_id: "release-2" }),
    );
    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(true);
    expect(result.report.applied).toContainEqual({ member_id: "member-a", from_version: "1.2.0", to_version: "1.2.0" });
  });
});

describe("fleet rollback apply", () => {
  function deployedState(): FleetUpdateState {
    return state(
      stateMember({ version: "1.2.0", release_id: "release-2" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b", version: "1.2.0", release_id: "release-2" }),
    );
  }

  it("rolls a planned release back to the previous versions", () => {
    const plan = planRollback(release(), previousRelease());
    const result = rollbackFleetRelease(plan, { state: deployedState(), appliedAt: LATER });

    expect(result.report).toEqual({
      schema: FLEET_UPDATE_REPORT_SCHEMA,
      ok: true,
      release_id: "release-1",
      action: "rollback",
      applied: [
        { member_id: "member-a", from_version: "1.2.0", to_version: "1.1.0" },
        { member_id: "member-b", from_version: "1.2.0", to_version: "1.1.0" },
      ],
      refused: [],
    });
    expect(result.state.updated_at).toBe(LATER);
    expect(result.state.members).toEqual([
      { member_id: "member-a", workcell_id: "workcell-a", version: "1.1.0", release_id: "release-1", applied_at: LATER },
      { member_id: "member-b", workcell_id: "workcell-b", version: "1.1.0", release_id: "release-1", applied_at: LATER },
    ]);
  });

  it("refuses when the state version does not match the plan", () => {
    const plan = planRollback(release(), previousRelease());
    const original = state(
      stateMember({ version: "1.0.0" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b", version: "1.2.0", release_id: "release-2" }),
    );
    const result = rollbackFleetRelease(plan, { state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused[0]?.reason).toContain("version mismatch: plan expects 1.2.0, state has 1.0.0");
    expect(result.state).toEqual(original);
  });

  it("refuses when a planned member is missing from the state", () => {
    const plan = planRollback(release(), previousRelease());
    const original = state(stateMember({ version: "1.2.0", release_id: "release-2" }));
    const result = rollbackFleetRelease(plan, { state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused).toContainEqual({ member_id: "member-b", reason: "member not found in update state" });
    expect(result.state).toEqual(original);
  });

  it("refuses a workcell mismatch between plan and state", () => {
    const plan = planRollback(release(), previousRelease());
    const original = state(
      stateMember({ workcell_id: "workcell-z", version: "1.2.0", release_id: "release-2" }),
      stateMember({ member_id: "member-b", workcell_id: "workcell-b", version: "1.2.0", release_id: "release-2" }),
    );
    const result = rollbackFleetRelease(plan, { state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused[0]?.reason).toContain("workcell mismatch");
    expect(result.state).toEqual(original);
  });

  it("refuses an invalid plan shape", () => {
    const plan = planRollback(release(), previousRelease());
    expect(validateFleetRollbackPlan(plan)).toEqual([]);
    expect(validateFleetRollbackPlan({ ...plan, schema: "dirgha.lab.fleet-rollback/2" })).toContain(
      `schema must be ${FLEET_ROLLBACK_SCHEMA}`,
    );
    expect(validateFleetRollbackPlan({ ...plan, members: [] })).toContain("members must be a non-empty array");
    expect(validateFleetRollbackPlan({ ...plan, members: [{ member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0", to_version: "0.9.0" }] })).toContain(
      "members[0].from_version must be strict semver",
    );
    expectFleetError(
      () => rollbackFleetRelease({ ...plan, members: [] }, { state: deployedState(), appliedAt: LATER }),
      "INVALID_ROLLBACK_PLAN",
    );
  });

  it("refuses a plan whose target is not semver-lower than its expected version", () => {
    const plan: FleetRollbackPlan = {
      schema: FLEET_ROLLBACK_SCHEMA,
      release_id: "release-1",
      target_release_id: "release-2",
      from_version: "1.1.0",
      to_version: "1.2.0",
      members: [{ member_id: "member-a", workcell_id: "workcell-a", from_version: "1.1.0", to_version: "1.2.0" }],
    };
    const original = state(stateMember());
    const result = rollbackFleetRelease(plan, { state: original, appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    expect(result.report.refused[0]?.reason).toContain("is not semver-lower");
    expect(result.state).toEqual(original);
  });
});

describe("fleet update crash safety", () => {
  it("a failed apply leaves the prior state file bytes unchanged", () => {
    const path = join(tempDir(), "fleet-state.json");
    saveFleetUpdateState(
      path,
      state(stateMember({ version: "2.0.0" }), stateMember({ member_id: "member-b", workcell_id: "workcell-b" })),
    );
    const before = readFileSync(path);

    const result = applyFleetRelease(sealedRelease(), { publicKey: PUBLIC_KEY, state: loadFleetUpdateState(path), appliedAt: LATER });
    expect(result.report.ok).toBe(false);
    // A failed apply must never be persisted: the prior bytes survive.
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});
