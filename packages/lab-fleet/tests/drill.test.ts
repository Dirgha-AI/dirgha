import { describe, expect, it } from "vitest";
import type { DriverHealth } from "../../lab-contracts/src/index.js";
import {
  FLEET_RELEASE_SCHEMA,
  FLEET_ROLLBACK_DRILL_SCHEMA,
  createFleetRegistry,
  createFleetUpdateState,
  runFleetRollbackDrill,
  type FleetMember,
  type FleetReleaseManifest,
  type FleetRollbackDrillInput,
  type FleetUpdateState,
  type FleetUpdateStateMember,
} from "../src/index.js";

const NOW = "2026-12-19T00:00:00.000Z";
const LATER = "2026-12-19T01:00:00.000Z";

function member(id: string): FleetMember {
  return {
    member_id: `member-${id}`,
    workcell_id: `workcell-${id}`,
    site: "site-a",
    software_version: "1.1.0",
    drivers: [{ instrument_id: `instrument-${id}`, kind: "spectrometer" }],
    registered_at: NOW,
  };
}

function health(state: DriverHealth["state"]): DriverHealth {
  return { state, checked_at: NOW, message: `${state} at ${NOW}` };
}

function release(overrides: Partial<FleetReleaseManifest> = {}): FleetReleaseManifest {
  return {
    schema: FLEET_RELEASE_SCHEMA,
    release_id: "release-2",
    version: "1.2.0",
    created_at: NOW,
    members: [
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.1.0", to_version: "1.2.0" },
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.1.0", to_version: "1.2.0" },
      { member_id: "member-c", workcell_id: "workcell-c", from_version: "1.1.0", to_version: "1.2.0" },
    ],
    artifact_sha256: "a".repeat(64),
    ...overrides,
  };
}

function previousRelease(): FleetReleaseManifest {
  return release({
    release_id: "release-1",
    version: "1.1.0",
    members: [
      { member_id: "member-a", workcell_id: "workcell-a", from_version: "1.0.0", to_version: "1.1.0" },
      { member_id: "member-b", workcell_id: "workcell-b", from_version: "1.0.0", to_version: "1.1.0" },
      { member_id: "member-c", workcell_id: "workcell-c", from_version: "1.0.0", to_version: "1.1.0" },
    ],
  });
}

function stateMember(id: string, version = "1.2.0", releaseId = "release-2"): FleetUpdateStateMember {
  return {
    member_id: `member-${id}`,
    workcell_id: `workcell-${id}`,
    version,
    release_id: releaseId,
    applied_at: NOW,
  };
}

function deployedState(...members: FleetUpdateStateMember[]): FleetUpdateState {
  return createFleetUpdateState(
    members.length === 0 ? [stateMember("a"), stateMember("b"), stateMember("c")] : members,
    { state_id: "fleet-state-1", updated_at: NOW },
  );
}

function drillInput(overrides: Partial<FleetRollbackDrillInput> = {}): FleetRollbackDrillInput {
  return {
    registry: createFleetRegistry([member("c"), member("a"), member("b")], { registry_id: "fleet-1", updated_at: NOW }),
    healthByInstrument: {
      "instrument-a": health("healthy"),
      "instrument-b": health("unavailable"),
      "instrument-c": health("healthy"),
    },
    currentRelease: release(),
    previousRelease: previousRelease(),
    state: deployedState(),
    now: NOW,
    appliedAt: LATER,
    ...overrides,
  };
}

describe("fleet health/rollback drill", () => {
  it("drains an unhealthy node and rolls the fleet back deterministically", () => {
    const report = runFleetRollbackDrill(drillInput());
    expect(report.schema).toBe(FLEET_ROLLBACK_DRILL_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.health.passed).toBe(false);
    expect(report.health.summary).toMatchObject({ members: 3, healthy: 2, unavailable: 1 });
    expect(report.unhealthy_members).toEqual(["member-b"]);
    expect(report.drained_members).toEqual(["member-b"]);
    expect(report.checks).toEqual({
      health_passed_before_rollback: false,
      rollback_applied: true,
      unhealthy_drained: true,
      all_members_restored: true,
    });
    expect(report.plan.members.map((entry) => entry.member_id)).toEqual(["member-a", "member-b", "member-c"]);
    expect(report.rollback).toMatchObject({ ok: true, action: "rollback", release_id: "release-1" });
    expect(report.final_state.members).toEqual([
      { member_id: "member-a", workcell_id: "workcell-a", version: "1.1.0", release_id: "release-1", applied_at: LATER },
      { member_id: "member-b", workcell_id: "workcell-b", version: "1.1.0", release_id: "release-1", applied_at: LATER },
      { member_id: "member-c", workcell_id: "workcell-c", version: "1.1.0", release_id: "release-1", applied_at: LATER },
    ]);
  });

  it("is byte-identical across repeated runs and independent of input member order", () => {
    const first = runFleetRollbackDrill(drillInput());
    const second = runFleetRollbackDrill(drillInput());
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));

    const reordered = runFleetRollbackDrill(drillInput({
      registry: createFleetRegistry([member("a"), member("b"), member("c")], { registry_id: "fleet-1", updated_at: NOW }),
      state: deployedState(stateMember("c"), stateMember("a"), stateMember("b")),
    }));
    expect(JSON.stringify(reordered)).toBe(JSON.stringify(first));
  });

  it("drains unknown-health members when health is missing", () => {
    const report = runFleetRollbackDrill(drillInput({
      healthByInstrument: {
        "instrument-a": health("healthy"),
        "instrument-c": health("healthy"),
      },
    }));
    expect(report.health.summary.unknown).toBe(1);
    expect(report.drained_members).toEqual(["member-b"]);
    expect(report.ok).toBe(true);
  });

  it("succeeds with no drains when every member is healthy", () => {
    const report = runFleetRollbackDrill(drillInput({
      healthByInstrument: {
        "instrument-a": health("healthy"),
        "instrument-b": health("healthy"),
        "instrument-c": health("healthy"),
      },
    }));
    expect(report.health.passed).toBe(true);
    expect(report.unhealthy_members).toEqual([]);
    expect(report.drained_members).toEqual([]);
    expect(report.checks.health_passed_before_rollback).toBe(true);
    expect(report.ok).toBe(true);
  });

  it("fails closed and leaves state untouched when rollback is refused", () => {
    const original = deployedState(stateMember("a", "1.1.0", "release-1"), stateMember("b"), stateMember("c"));
    const report = runFleetRollbackDrill(drillInput({ state: original }));
    expect(report.ok).toBe(false);
    expect(report.checks.rollback_applied).toBe(false);
    expect(report.checks.all_members_restored).toBe(false);
    expect(report.rollback.ok).toBe(false);
    expect(report.rollback.refused).toHaveLength(1);
    expect(report.final_state).toEqual(original);
    expect(report.drained_members).toEqual(["member-b"]);
  });

  it("rejects invalid release manifests and registry inputs", () => {
    expect(() => runFleetRollbackDrill(drillInput({
      currentRelease: { ...release(), artifact_sha256: "not-a-hash" },
    }))).toThrow(/invalid current release/);
    expect(() => runFleetRollbackDrill(drillInput({
      registry: { ...createFleetRegistry([member("a")]), schema: "dirgha.lab.fleet-registry/9" } as never,
    }))).toThrow();
  });
});
