/** Offline tests for the deterministic mock lab runtime. */

import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  WORKCELL_SCHEMA,
  type CompiledAction,
  type LabCapability,
  type LabCommand,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { MockLabRuntime } from "../src/index.js";

const DIGEST = "a".repeat(64);

function capability(): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "reader-1",
    kind: "plate_reader",
    actions: [
      { name: "measure", effect: "read", risk: "low", reversible: true },
      { name: "move", effect: "physical", risk: "moderate", reversible: false },
    ],
    limits: {},
    health: "healthy",
    provenance: "simulated",
  };
}

function workcell(): LabWorkcell {
  return { schema: WORKCELL_SCHEMA, workcell_id: "cell-1", instruments: [capability()], provenance: "simulated" };
}

function action(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "measure-1",
    capability: "measure",
    instrument_id: "reader-1",
    parameters: {},
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: [],
    ...overrides,
  };
}

function command(overrides: Partial<LabCommand> = {}): LabCommand {
  return { command_id: "cmd-1", action: action(), arguments_digest: DIGEST, ...overrides };
}

describe("MockLabRuntime", () => {
  it("executes read actions and appends a verifiable audit event", async () => {
    const runtime = new MockLabRuntime(workcell());
    const result = await runtime.execute(command());
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toHaveLength(1);
    expect(runtime.verifyAudit()).toEqual([]);
    expect(runtime.auditSnapshot()[0]).toMatchObject({ command_id: "cmd-1", action_id: "measure-1", status: "succeeded" });
  });

  it("requires approval for physical actions", async () => {
    const runtime = new MockLabRuntime(workcell());
    const physical = command({ action: action({ id: "move-1", capability: "move", effect: "physical", risk: "moderate", reversible: false }) });
    const denied = await runtime.execute(physical);
    expect(denied.error?.code).toBe("APPROVAL_REQUIRED");
    const allowed = await runtime.execute({ ...physical, approval_ref: "approval-1" });
    expect(allowed.status).toBe("succeeded");
  });

  it("rejects physical low-risk actions", async () => {
    const runtime = new MockLabRuntime(workcell());
    const result = await runtime.execute(command({ action: action({ capability: "move", effect: "physical", risk: "low" }) }));
    expect(result.error?.code).toBe("PHYSICAL_LOW_RISK");
  });

  it("rejects unknown instruments, capabilities and metadata mismatch", async () => {
    const runtime = new MockLabRuntime(workcell());
    expect((await runtime.execute(command({ action: action({ instrument_id: "missing" }) }))).error?.code).toBe("UNKNOWN_INSTRUMENT");
    expect((await runtime.execute(command({ action: action({ capability: "missing" }) }))).error?.code).toBe("UNKNOWN_CAPABILITY");
    expect((await runtime.execute(command({ action: action({ reversible: false }) }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
  });

  it("rejects invalid command digests and injected failures", async () => {
    const runtime = new MockLabRuntime(workcell(), { fail_action_ids: ["measure-1"] });
    expect((await runtime.execute(command({ arguments_digest: "bad" }))).error?.code).toBe("INVALID_ARGUMENTS_DIGEST");
    expect((await runtime.execute(command())).error?.code).toBe("INJECTED_ACTION_FAILURE");
  });

  it("fails closed for unavailable instruments and invalid workcells", async () => {
    const runtime = new MockLabRuntime(workcell(), { unavailable_instrument_ids: ["reader-1"] });
    expect((await runtime.execute(command())).error?.code).toBe("INSTRUMENT_UNAVAILABLE");
    const invalid = new MockLabRuntime({ ...workcell(), instruments: [] });
    expect((await invalid.execute(command())).error?.code).toBe("INVALID_WORKCELL");
  });

  it("stop prevents later execution until reset", async () => {
    const runtime = new MockLabRuntime(workcell());
    await runtime.stop();
    expect((await runtime.execute(command())).error?.code).toBe("RUNTIME_STOPPED");
    await runtime.reset();
    expect((await runtime.execute(command())).status).toBe("succeeded");
  });

  it("detects audit tampering", async () => {
    const runtime = new MockLabRuntime(workcell());
    await runtime.execute(command());
    const snapshot = runtime.auditSnapshot() as unknown as Array<Record<string, unknown>>;
    snapshot[0].status = "failed";
    expect(runtime.verifyAudit()).toEqual([]); // snapshot is defensive
    const audit = (runtime as unknown as { audit: Array<Record<string, unknown>> }).audit;
    audit[0].status = "failed";
    expect(runtime.verifyAudit().join(" ")).toContain("hash does not match");
  });

  it("reports health and active command state honestly", async () => {
    const runtime = new MockLabRuntime(workcell());
    expect(await runtime.health()).toMatchObject({ state: "idle", active_command_id: null });
    await runtime.stop();
    expect(await runtime.health()).toMatchObject({ state: "stopped" });
  });

  it("uses injected clock and RNG deterministically and marks audit events simulated", async () => {
    const build = () => {
      let current = 10;
      let drawIndex = 0;
      const draws = [0.25, 0.75];
      const runtime = new MockLabRuntime(workcell(), {
        clock: {
          now_s: () => current,
          advance_s: (seconds: number) => { current += seconds; },
        },
        rng: { next: () => draws[drawIndex++]! },
      });
      return { runtime, clockNow: () => current };
    };
    const first = build();
    const result = await first.runtime.execute(command({ action: action({ max_duration_s: 3 }) }));
    expect(result.status).toBe("succeeded");
    expect(first.clockNow()).toBe(13);
    expect(first.runtime.auditSnapshot()[0]).toMatchObject({
      simulated: true,
      clock_s: 13,
      rng_draw: 0.25,
    });
    expect(first.runtime.verifyAudit()).toEqual([]);
    await first.runtime.execute(command({ command_id: "cmd-2" }));
    expect(first.runtime.auditSnapshot()[1]).toMatchObject({ clock_s: 14, rng_draw: 0.75 });

    const second = build();
    const secondResult = await second.runtime.execute(command({ action: action({ max_duration_s: 3 }) }));
    expect(secondResult.artifacts).toEqual(result.artifacts);
  });

  it("rejects invalid injected clock and RNG outputs without throwing", async () => {
    const badRng = new MockLabRuntime(workcell(), { rng: { next: () => 2 } });
    expect((await badRng.execute(command())).error?.code).toBe("INVALID_RNG_OUTPUT");
    expect(badRng.verifyAudit()).toEqual([]);
    const badClock = new MockLabRuntime(workcell(), {
      clock: { now_s: () => Number.NaN, advance_s: () => undefined },
    });
    expect((await badClock.execute(command())).error?.code).toBe("INVALID_CLOCK_OUTPUT");
    expect(badClock.verifyAudit()).toEqual([]);
  });
});
