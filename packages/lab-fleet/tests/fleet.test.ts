import { describe, expect, it } from "vitest";
import type { CalibrationRecord, DriverHealth } from "../../lab-contracts/src/index.js";
import {
  FLEET_CALIBRATION_SCHEMA,
  FLEET_HEALTH_SCHEMA,
  FLEET_REGISTRY_SCHEMA,
  FLEET_RELEASE_SCHEMA,
  FLEET_RELEASE_SIGNATURE_SCHEME,
  FLEET_ROLLBACK_SCHEMA,
  FleetError,
  addFleetMember,
  aggregateFleetHealth,
  calibrationExpirySweep,
  compareSemver,
  createFleetRegistry,
  isSemver,
  parseSemver,
  planRollback,
  removeFleetMember,
  sealFleetRelease,
  validateFleetRegistry,
  validateFleetReleaseManifest,
  verifyFleetRelease,
  type FleetErrorCode,
  type FleetMember,
  type FleetRegistry,
  type FleetReleaseManifest,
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
const KEY = "fleet-test-hmac-key";

function member(overrides: Partial<FleetMember> = {}): FleetMember {
  return {
    member_id: "member-a",
    workcell_id: "workcell-a",
    site: "site-a",
    software_version: "1.0.0",
    drivers: [{ instrument_id: "instrument-a", kind: "spectrometer" }],
    registered_at: NOW,
    ...overrides,
  };
}

function registry(...members: FleetMember[]): FleetRegistry {
  return createFleetRegistry(members, { registry_id: "fleet-1", updated_at: NOW });
}

function health(state: DriverHealth["state"], checked_at = NOW): DriverHealth {
  return { state, checked_at, message: `${state} at ${checked_at}` };
}

function calibration(overrides: Partial<CalibrationRecord> = {}): CalibrationRecord {
  return {
    instrument_id: "instrument-a",
    status: "valid",
    calibrated_at: "2026-01-01T00:00:00.000Z",
    valid_until: "2027-06-01T00:00:00.000Z",
    ...overrides,
  };
}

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
    notes: "offline release",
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

describe("fleet registry", () => {
  it("creates a schema-valid registry with sorted members and deterministic defaults", () => {
    const created = createFleetRegistry([
      member({ member_id: "member-b", workcell_id: "workcell-b", drivers: [{ instrument_id: "instrument-b", kind: "plate-reader" }] }),
      member(),
    ]);
    expect(created.schema).toBe(FLEET_REGISTRY_SCHEMA);
    expect(created.updated_at).toBe("1970-01-01T00:00:00.000Z");
    expect(created.members.map((entry) => entry.member_id)).toEqual(["member-a", "member-b"]);
    expect(created.registry_id).toMatch(/^fleet-registry-[a-f0-9]{64}$/);
    expect(validateFleetRegistry(created)).toEqual([]);
  });

  it("rejects a registry with the wrong schema, a bad timestamp or a malformed member", () => {
    const base = registry();
    expect(validateFleetRegistry({ ...base, schema: "dirgha.lab.fleet-registry/2" })).toContain(
      `schema must be ${FLEET_REGISTRY_SCHEMA}`,
    );
    expect(validateFleetRegistry({ ...base, updated_at: "not-a-date" })).toContain("updated_at must be an ISO timestamp");
    expect(validateFleetRegistry({ ...base, members: [member({ drivers: [] })] })).toContain(
      "members[0]: drivers must be a non-empty array",
    );
  });

  it("rejects duplicate member IDs across the registry", () => {
    const errors = validateFleetRegistry({ ...registry(), members: [member(), member({ workcell_id: "workcell-b" })] });
    expect(errors).toContain("member IDs must be unique");
  });

  it("rejects duplicate workcell IDs across the registry", () => {
    const errors = validateFleetRegistry({ ...registry(), members: [member(), member({ member_id: "member-b" })] });
    expect(errors).toContain("workcell IDs must be unique");
  });

  it("rejects malformed members: bad timestamp, missing fields and duplicate instruments", () => {
    const errors = validateFleetRegistry({
      ...registry(),
      members: [member({ site: "", registered_at: "yesterday" })],
    });
    expect(errors).toContain("members[0]: site must be a non-empty string");
    expect(errors).toContain("members[0]: registered_at must be an ISO timestamp");

    const duplicateInstrument = validateFleetRegistry({
      ...registry(),
      members: [member({ drivers: [{ instrument_id: "instrument-a", kind: "a" }, { instrument_id: "instrument-a", kind: "b" }] })],
    });
    expect(duplicateInstrument).toContain("members[0]: drivers[1].instrument_id must be unique within the member");
  });

  it("adds a member, stamps updated_at from the injected clock and keeps the input unchanged", () => {
    const base = registry(member());
    const added = addFleetMember(base, member({ member_id: "member-0", workcell_id: "workcell-0" }), LATER);
    expect(added.members.map((entry) => entry.member_id)).toEqual(["member-0", "member-a"]);
    expect(added.updated_at).toBe(LATER);
    expect(base.members).toHaveLength(1);
    expect(base.updated_at).toBe(NOW);
  });

  it("refuses to add a duplicate member or a duplicate workcell", () => {
    const base = registry(member());
    expectFleetError(() => addFleetMember(base, member(), LATER), "DUPLICATE_MEMBER");
    expectFleetError(() => addFleetMember(base, member({ member_id: "member-b" }), LATER), "DUPLICATE_WORKCELL");
    expectFleetError(() => addFleetMember(base, member({ member_id: "member-b", drivers: [] }), LATER), "INVALID_MEMBER");
  });

  it("removes a member by ID", () => {
    const base = registry(member(), member({ member_id: "member-b", workcell_id: "workcell-b", drivers: [{ instrument_id: "instrument-b", kind: "plate-reader" }] }));
    const removed = removeFleetMember(base, "member-a", LATER);
    expect(removed.members.map((entry) => entry.member_id)).toEqual(["member-b"]);
    expect(removed.updated_at).toBe(LATER);
  });

  it("refuses to remove an unknown member", () => {
    expectFleetError(() => removeFleetMember(registry(), "member-z", LATER), "MEMBER_NOT_FOUND");
  });
});

describe("fleet health aggregation", () => {
  it("reports a fully healthy fleet as passed", () => {
    const report = aggregateFleetHealth(registry(member()), { "instrument-a": health("healthy") }, NOW);
    expect(report.schema).toBe(FLEET_HEALTH_SCHEMA);
    expect(report.passed).toBe(true);
    expect(report.summary).toEqual({ members: 1, healthy: 1, degraded: 0, unavailable: 0, unknown: 0 });
    expect(report.members[0]).toEqual({
      member_id: "member-a",
      status: "healthy",
      instruments: [{ instrument_id: "instrument-a", state: "healthy", checked_at: NOW }],
    });
  });

  it("classifies missing health as unknown, never healthy, and fails the report", () => {
    const report = aggregateFleetHealth(registry(member()), {}, NOW);
    expect(report.passed).toBe(false);
    expect(report.summary).toEqual({ members: 1, healthy: 0, degraded: 0, unavailable: 0, unknown: 1 });
    expect(report.members[0]?.status).toBe("unknown");
    expect(report.members[0]?.instruments[0]).toEqual({
      instrument_id: "instrument-a",
      state: "unknown",
      checked_at: null,
    });
  });

  it("aggregates degraded drivers per member and counts healthy members separately", () => {
    const report = aggregateFleetHealth(
      registry(member(), member({ member_id: "member-b", workcell_id: "workcell-b", drivers: [{ instrument_id: "instrument-b", kind: "plate-reader" }] })),
      { "instrument-a": health("healthy"), "instrument-b": health("degraded") },
      NOW,
    );
    expect(report.passed).toBe(false);
    expect(report.summary).toEqual({ members: 2, healthy: 1, degraded: 1, unavailable: 0, unknown: 0 });
  });

  it("lets unavailable outrank degraded and healthy", () => {
    const report = aggregateFleetHealth(
      registry(member({ drivers: [{ instrument_id: "instrument-a", kind: "a" }, { instrument_id: "instrument-b", kind: "b" }] })),
      { "instrument-a": health("degraded"), "instrument-b": health("unavailable") },
      NOW,
    );
    expect(report.members[0]?.status).toBe("unavailable");
    expect(report.summary.unavailable).toBe(1);
  });

  it("keeps a partially unknown member unknown rather than healthy", () => {
    const report = aggregateFleetHealth(
      registry(member({ drivers: [{ instrument_id: "instrument-a", kind: "a" }, { instrument_id: "instrument-b", kind: "b" }] })),
      { "instrument-a": health("healthy") },
      NOW,
    );
    expect(report.members[0]?.status).toBe("unknown");
    expect(report.passed).toBe(false);
  });

  it("treats malformed and future-dated health as unknown", () => {
    const malformed = aggregateFleetHealth(registry(member()), { "instrument-a": { state: "healthy" } as DriverHealth }, NOW);
    expect(malformed.members[0]?.instruments[0]?.state).toBe("unknown");

    const future = aggregateFleetHealth(registry(member()), { "instrument-a": health("healthy", "2027-01-01T00:00:00.000Z") }, NOW);
    expect(future.members[0]?.instruments[0]?.state).toBe("unknown");
    expect(future.members[0]?.instruments[0]?.checked_at).toBe("2027-01-01T00:00:00.000Z");
  });

  it("sorts instruments, ignores health for unregistered instruments and passes an empty fleet vacuously", () => {
    const report = aggregateFleetHealth(
      registry(member({ drivers: [{ instrument_id: "instrument-b", kind: "b" }, { instrument_id: "instrument-a", kind: "a" }] })),
      { "instrument-a": health("healthy"), "instrument-b": health("healthy"), "instrument-z": health("unavailable") },
      NOW,
    );
    expect(report.members[0]?.instruments.map((entry) => entry.instrument_id)).toEqual(["instrument-a", "instrument-b"]);
    expect(report.summary.unavailable).toBe(0);

    const empty = aggregateFleetHealth(registry(), {}, NOW);
    expect(empty.passed).toBe(true);
    expect(empty.summary).toEqual({ members: 0, healthy: 0, degraded: 0, unavailable: 0, unknown: 0 });
  });

  it("rejects an invalid registry or a non-object health map", () => {
    expectFleetError(() => aggregateFleetHealth({ ...registry(), updated_at: "bad" }, {}, NOW), "INVALID_REGISTRY");
    expectFleetError(() => aggregateFleetHealth(registry(member()), [] as unknown as Record<string, DriverHealth>, NOW), "INVALID_INPUT");
  });
});

describe("calibration expiry sweep", () => {
  function calibrationRegistry(): FleetRegistry {
    return registry(member({
      drivers: [
        { instrument_id: "instrument-valid", kind: "a" },
        { instrument_id: "instrument-expiring", kind: "b" },
        { instrument_id: "instrument-expired", kind: "c" },
        { instrument_id: "instrument-missing", kind: "d" },
      ],
    }));
  }

  it("buckets valid, expiring, expired and missing records and sorts entries", () => {
    const report = calibrationExpirySweep(
      calibrationRegistry(),
      {
        "instrument-valid": calibration({ instrument_id: "instrument-valid" }),
        "instrument-expiring": calibration({ instrument_id: "instrument-expiring", valid_until: "2027-01-01T00:00:00.000Z" }),
        "instrument-expired": calibration({ instrument_id: "instrument-expired", valid_until: "2026-12-01T00:00:00.000Z" }),
      },
      NOW,
      30,
    );
    expect(report.schema).toBe(FLEET_CALIBRATION_SCHEMA);
    expect(report).toMatchObject({ valid: 1, expiring: 1, expired: 1, missing: 1 });
    expect(report.entries.map((entry) => entry.instrument_id)).toEqual([
      "instrument-expired",
      "instrument-expiring",
      "instrument-missing",
      "instrument-valid",
    ]);
    const expiring = report.entries.find((entry) => entry.instrument_id === "instrument-expiring");
    expect(expiring?.days_remaining).toBe(16);
    const expired = report.entries.find((entry) => entry.instrument_id === "instrument-expired");
    expect(expired?.days_remaining).toBeLessThanOrEqual(0);
  });

  it("treats invalid status, unattributable records and valid records without expiry as unusable", () => {
    const report = calibrationExpirySweep(
      registry(member({ drivers: [{ instrument_id: "instrument-a", kind: "a" }, { instrument_id: "instrument-b", kind: "b" }] })),
      {
        "instrument-a": calibration({ instrument_id: "instrument-a", status: "invalid" }),
        "instrument-b": calibration({ instrument_id: "instrument-other" }),
      },
      NOW,
      30,
    );
    expect(report.expired).toBe(1);
    expect(report.missing).toBe(1);

    const noExpiry = calibrationExpirySweep(
      registry(member()),
      { "instrument-a": calibration({ valid_until: undefined }) },
      NOW,
      30,
    );
    expect(noExpiry.expired).toBe(1);
  });

  it("rejects a negative horizon and an invalid registry", () => {
    expectFleetError(() => calibrationExpirySweep(registry(member()), {}, NOW, -1), "INVALID_INPUT");
    expectFleetError(() => calibrationExpirySweep({ ...registry(), updated_at: "bad" }, {}, NOW, 30), "INVALID_REGISTRY");
  });
});

describe("semver", () => {
  it("orders core versions", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.3", "1.2.4")).toBe(-1);
    expect(compareSemver("2.0.0", "1.9.9")).toBe(1);
    expect(compareSemver("1.10.0", "1.9.0")).toBe(1);
  });

  it("orders prereleases by semver precedence and ignores build metadata", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2")).toBe(-1);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareSemver("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(parseSemver("1.2.3-rc.1+build")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ["rc", 1] });
  });

  it("rejects malformed versions", () => {
    for (const value of ["1.0", "v1.0.0", "01.0.0", "1.0.0.0", "1.0.0-", "1.0.0-01", ""]) {
      expect(isSemver(value)).toBe(false);
    }
    expect(() => parseSemver("nope")).toThrowError(FleetError);
    try {
      parseSemver("nope");
    } catch (error) {
      expect((error as FleetError).code).toBe("INVALID_SEMVER");
    }
  });
});

describe("fleet release sealing", () => {
  it("round-trips an Ed25519-sealed release through verification", () => {
    const sealed = sealFleetRelease(release(), { privateKey: PRIVATE_KEY, keyId: "fleet-key-1" });
    expect(sealed.scheme).toBe(FLEET_RELEASE_SIGNATURE_SCHEME);
    expect(sealed.scheme).toBe("ed25519-v1");
    expect(sealed.key_id).toBe("fleet-key-1");
    expect(sealed.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(sealed.manifest).toEqual(release());
    expect(verifyFleetRelease(sealed, { publicKey: PUBLIC_KEY })).toEqual({ ok: true, errors: [] });
    expect(verifyFleetRelease(sealed, { trustStore: {
      schema: "dirgha.lab.trust-store/1",
      keys: [{ key_id: "fleet-key-1", public_key: PUBLIC_KEY, status: "active" }],
    }, keyId: "fleet-key-1" })).toEqual({ ok: true, errors: [] });
  });

  it("fails verification with the wrong public key or unknown trust key", () => {
    const sealed = sealFleetRelease(release(), { privateKey: PRIVATE_KEY, keyId: "fleet-key-1" });
    const result = verifyFleetRelease(sealed, { publicKey: OTHER_PUBLIC_KEY });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("Ed25519 signature verification failed");
    const unknown = verifyFleetRelease(sealed, {
      trustStore: { schema: "dirgha.lab.trust-store/1", keys: [{ key_id: "other", public_key: OTHER_PUBLIC_KEY }] },
      keyId: "other",
    });
    expect(unknown.ok).toBe(false);
  });

  it("rejects a tampered manifest, member or key id", () => {
    const sealed = sealFleetRelease(release(), { privateKey: PRIVATE_KEY, keyId: "fleet-key-1" });
    const tampered = { ...sealed, manifest: { ...sealed.manifest, version: "1.2.1" } };
    expect(verifyFleetRelease(tampered, { publicKey: PUBLIC_KEY }).ok).toBe(false);
    const memberTampered = {
      ...sealed,
      manifest: {
        ...sealed.manifest,
        members: sealed.manifest.members.map((entry) => ({ ...entry, to_version: "9.9.9" })),
      },
    };
    expect(verifyFleetRelease(memberTampered, { publicKey: PUBLIC_KEY }).ok).toBe(false);
    expect(verifyFleetRelease({ ...sealed, key_id: "fleet-key-2" }, { publicKey: PUBLIC_KEY }).ok).toBe(false);
  });

  it("rejects a tampered signature or scheme downgrade", () => {
    const sealed = sealFleetRelease(release(), { privateKey: PRIVATE_KEY });
    const last = sealed.signature.at(-1) === "A" ? "B" : "A";
    const badSignature = { ...sealed, signature: `${sealed.signature.slice(0, -1)}${last}` };
    expect(verifyFleetRelease(badSignature, { publicKey: PUBLIC_KEY }).ok).toBe(false);
    expect(verifyFleetRelease({ ...sealed, scheme: "unsigned-dev" }, { publicKey: PUBLIC_KEY }).ok).toBe(false);
  });

  it("requires Ed25519 by default and gates legacy HMAC behind explicit opt-in", () => {
    expectFleetError(() => sealFleetRelease(release(), { hmacKey: KEY }), "INVALID_INPUT");
    expectFleetError(() => sealFleetRelease(release(), { hmacKey: KEY, scheme: "hmac-sha256-dev" }), "INVALID_INPUT");
    const legacy = sealFleetRelease(release(), { scheme: "hmac-sha256-dev", hmacKey: KEY, allowLegacyHmac: true });
    expect(legacy.scheme).toBe("hmac-sha256-dev");
    expect(verifyFleetRelease(legacy, { hmacKey: KEY }).ok).toBe(false);
    expect(verifyFleetRelease(legacy, { hmacKey: KEY, allowLegacyHmac: true })).toEqual({ ok: true, errors: [] });
    expect(verifyFleetRelease(legacy, { hmacKey: "another-key", allowLegacyHmac: true }).errors)
      .toContain("HMAC signature verification failed");
  });

  it("returns structured errors for malformed envelopes instead of throwing", () => {
    expect(verifyFleetRelease(null).ok).toBe(false);
    const empty = verifyFleetRelease({}, { publicKey: PUBLIC_KEY });
    expect(empty.ok).toBe(false);
    expect(empty.errors.length).toBeGreaterThan(0);
    expect(verifyFleetRelease(sealFleetRelease(release(), { privateKey: PRIVATE_KEY })).errors).toContain(
      "Ed25519 verification requires a valid public CryptoKey or PEM",
    );
    expect(verifyFleetRelease(sealFleetRelease(release(), { privateKey: PRIVATE_KEY }), { publicKey: "" }).ok).toBe(false);
  });

  it("refuses to seal an invalid manifest or missing/invalid private key", () => {
    expectFleetError(() => sealFleetRelease(release({ artifact_sha256: "xyz" }), { privateKey: PRIVATE_KEY }), "INVALID_RELEASE");
    expectFleetError(() => sealFleetRelease(release(), {}), "INVALID_INPUT");
    expectFleetError(() => sealFleetRelease(release(), { privateKey: "bad" }), "INVALID_INPUT");
  });

  it("validates release manifests: semver, artifact hash, unique members and notes", () => {
    expect(validateFleetReleaseManifest(release())).toEqual([]);
    const errors = validateFleetReleaseManifest(release({
      version: "1.2",
      artifact_sha256: "ABC",
      notes: "",
      members: [
        { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: "1.1.0" },
        { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.1.0", to_version: "1.2.0" },
      ],
    }));
    expect(errors).toContain("version must be strict semver");
    expect(errors).toContain("artifact_sha256 must be lowercase sha256 hex");
    expect(errors).toContain("notes must be a non-empty string");
    expect(errors).toContain("member IDs must be unique");
    expect(errors).toContain("workcell IDs must be unique");
  });
});

describe("rollback planning", () => {
  it("builds a deterministic per-member plan sorted by member ID", () => {
    const plan = planRollback(release(), previousRelease());
    expect(plan.schema).toBe(FLEET_ROLLBACK_SCHEMA);
    expect(plan).toMatchObject({
      release_id: "release-2",
      target_release_id: "release-1",
      from_version: "1.2.0",
      to_version: "1.1.0",
    });
    expect(plan.members).toEqual([
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.2.0", to_version: "1.1.0" },
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.2.0", to_version: "1.1.0" },
    ]);
  });

  it("refuses when the previous version is equal or higher", () => {
    expectFleetError(() => planRollback(release(), release()), "ROLLBACK_REFUSED");
    expectFleetError(() => planRollback(previousRelease(), release()), "ROLLBACK_REFUSED");
  });

  it("refuses when release members do not match", () => {
    expectFleetError(
      () => planRollback(release(), previousRelease({ members: [{ member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: "1.1.0" }] })),
      "ROLLBACK_REFUSED",
    );
    expectFleetError(
      () => planRollback(release(), previousRelease({ members: [
        { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: "1.1.0" },
        { member_id: "member-c", workcell_id: "workcell-c", from_version: "1.0.0", to_version: "1.1.0" },
      ] })),
      "ROLLBACK_REFUSED",
    );
  });

  it("refuses when a member workcell does not match", () => {
    expectFleetError(
      () => planRollback(release(), previousRelease({ members: [
        { member_id: "member-a", workcell_id: "workcell-z", from_version: "1.0.0", to_version: "1.1.0" },
        { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.0.0", to_version: "1.1.0" },
      ] })),
      "ROLLBACK_REFUSED",
    );
  });

  it("refuses invalid release manifests", () => {
    expectFleetError(() => planRollback(release({ version: "1.2" }), previousRelease()), "INVALID_RELEASE");
    expectFleetError(() => planRollback(release(), previousRelease({ artifact_sha256: "nope" })), "INVALID_RELEASE");
  });
});
