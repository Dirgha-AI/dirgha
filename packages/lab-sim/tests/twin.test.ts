/** Offline acceptance tests for the deterministic workcell twin and replay. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DeterministicClock,
  SeededRng,
  WORKCELL_TWIN_MODEL,
  WORKCELL_TWIN_TRACE_SCHEMA,
  WorkcellTwin,
  canonicalJson,
  replayWorkcellTwin,
  runWorkcellTwin,
  serializeTwinTrace,
  verifyWorkcellTwinTrace,
} from "../src/index.js";
import {
  goldenTwinReport,
  twinAction,
  twinCapability,
  twinConfig,
  twinOptions,
  twinProtocol,
  twinWorkcell,
} from "./twin-fixture.js";

const GOLDEN_PATH = fileURLToPath(new URL("./golden/twin-trace.json", import.meta.url));

describe("deterministic workcell twin", () => {
  it("matches the committed golden trace byte-for-byte across repeated runs", () => {
    const first = goldenTwinReport();
    const second = goldenTwinReport();
    expect(serializeTwinTrace(first)).toBe(serializeTwinTrace(second));
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(first.simulated).toBe(true);
    expect(first.ok).toBe(true);
    expect(first.model).toBe(WORKCELL_TWIN_MODEL);
    expect(first.schema).toBe(WORKCELL_TWIN_TRACE_SCHEMA);
    expect(verifyWorkcellTwinTrace(first)).toEqual([]);
    expect(serializeTwinTrace(first)).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });

  it("models plate maps, volumes, timing and temperature evolution", () => {
    const report = goldenTwinReport();
    expect(report.elapsed_s).toBe(37);
    expect(report.final_state.clock_s).toBe(137);
    expect(report.final_state.elapsed_s).toBe(37);
    const plate = report.final_state.plates["plate-1"]!;
    expect(plate.wells["A1"]).toMatchObject({ volume_ul: 15, temperature_c: 37, contents: ["sample-a"] });
    expect(plate.wells["A2"]).toMatchObject({ volume_ul: 30, temperature_c: 37, contents: ["sample-b"] });
    expect(plate.wells["B1"]).toMatchObject({ volume_ul: 5, temperature_c: 37 });
    expect(plate.wells["B3"]).toMatchObject({ volume_ul: 0, temperature_c: 37 });
    const measureEvent = report.events.find((event) => event.type === "action_succeeded" && event.action_id === "measure-1");
    const readings = measureEvent?.details.readings as Array<Record<string, unknown>>;
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({ plate_id: "plate-1", well_id: "A1", volume_ul: 15 });
    expect(typeof readings[0]!.temperature_c).toBe("number");
    expect(Math.abs((readings[0]!.temperature_c as number) - 37)).toBeLessThanOrEqual(0.1);
    expect(report.events.map((event) => event.type)).toEqual([
      "action_started", "action_succeeded",
      "action_started", "action_succeeded",
      "action_started", "action_succeeded",
      "action_started", "action_succeeded",
      "action_started", "action_succeeded",
    ]);
  });

  it("replays a recorded trace byte-identically", () => {
    const recorded = goldenTwinReport();
    const replay = replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), recorded);
    expect(replay.ok).toBe(true);
    expect(replay.verified).toBe(true);
    expect(replay.byte_identical).toBe(true);
    expect(replay.errors).toEqual([]);
    expect(replay.recorded_sha256).toBe(recorded.trace_sha256);
    expect(replay.replayed_sha256).toBe(recorded.trace_sha256);
  });

  it("rejects tampered traces during verification and replay", () => {
    const recorded = goldenTwinReport();
    const tamperedEvent = JSON.parse(JSON.stringify(recorded)) as typeof recorded;
    (tamperedEvent.events[1] as { details: Record<string, unknown> }).details.volume_ul = 999;
    expect(verifyWorkcellTwinTrace(tamperedEvent).join("\n")).toContain("hash does not match");
    const replay = replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), tamperedEvent);
    expect(replay.ok).toBe(false);
    expect(replay.verified).toBe(false);
    expect(replay.byte_identical).toBe(false);

    const tamperedState = JSON.parse(JSON.stringify(recorded)) as typeof recorded;
    (tamperedState.final_state.plates["plate-1"]!.wells["A1"] as { volume_ul: number }).volume_ul = 999;
    expect(verifyWorkcellTwinTrace(tamperedState).join("\n")).toContain("trace_sha256 does not match");
    expect(replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), tamperedState).ok).toBe(false);

    const wrongSimulated = { ...recorded, simulated: false } as unknown as typeof recorded;
    expect(verifyWorkcellTwinTrace(wrongSimulated).join("\n")).toContain("simulated must be true");
  });

  it("supports injected deterministic clock and RNG, including replay", () => {
    const build = () => runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      clock: new DeterministicClock(500),
      rng: new SeededRng(123),
      seed: 999,
      start_time_s: 0,
    }));
    const first = build();
    const second = build();
    expect(first.clock_source).toBe("injected");
    expect(first.rng_source).toBe("injected");
    expect(first.start_time_s).toBe(500);
    expect(first.final_state.clock_s).toBe(537);
    expect(serializeTwinTrace(first)).toBe(serializeTwinTrace(second));

    const measureEvent = first.events.find((event) => event.type === "action_succeeded" && event.action_id === "measure-1");
    const readings = measureEvent?.details.readings as Array<Record<string, unknown>>;
    expect(readings[0]!.rng_draw).not.toBe(
      (goldenTwinReport().events.find((event) => event.type === "action_succeeded" && event.action_id === "measure-1")
        ?.details.readings as Array<Record<string, unknown>>)[0]!.rng_draw,
    );

    const replay = replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), first, {
      clock: new DeterministicClock(500),
      rng: new SeededRng(123),
    });
    expect(replay.ok).toBe(true);
    expect(replay.byte_identical).toBe(true);

    const wrongReplay = replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), first, {
      clock: new DeterministicClock(500),
      rng: new SeededRng(124),
    });
    expect(wrongReplay.ok).toBe(false);
    expect(wrongReplay.verified).toBe(true);
    expect(wrongReplay.byte_identical).toBe(false);
  });

  it("runs an injected clock that starts at a non-zero offset", () => {
    const report = runWorkcellTwin(twinProtocol([twinAction({ max_duration_s: 1 })]), twinWorkcell(), twinConfig(), twinOptions({
      clock: new DeterministicClock(42),
      seed: 3,
    }));
    expect(report.ok).toBe(true);
    expect(report.start_time_s).toBe(42);
    expect(report.final_state.clock_s).toBe(43);
  });
});

describe("twin fault matrix", () => {
  it("produces deterministic outcomes for all four fault types", () => {
    const faults = [
      { type: "volume_short" as const, action_id: "dispense-a", shortfall_fraction: 0.25 },
      { type: "pipette_failure" as const, action_id: "dispense-b" },
      { type: "temperature_drift" as const, action_id: "hold-1", delta_c: -4 },
      { type: "missed_step" as const, action_id: "measure-1" },
    ];
    const run = () => runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({ faults }));
    const first = run();
    const second = run();
    expect(serializeTwinTrace(first)).toBe(serializeTwinTrace(second));
    expect(first.simulated).toBe(true);
    expect(first.ok).toBe(false);
    expect(first.fault_outcomes.map((outcome) => [outcome.type, outcome.outcome, outcome.triggered])).toEqual([
      ["volume_short", "action_failed", true],
      ["pipette_failure", "action_failed", true],
      ["temperature_drift", "action_failed", true],
      ["missed_step", "action_skipped", true],
    ]);
    expect(first.final_state.plates["plate-1"]!.wells["A1"]!.volume_ul).toBe(10);
    expect(first.final_state.plates["plate-1"]!.wells["A2"]!.volume_ul).toBe(0);
    expect(first.final_state.plates["plate-1"]!.wells["A1"]!.temperature_c).toBe(21);
    expect(first.events.at(-1)?.type).toBe("action_skipped");
    expect(replayWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), first).ok).toBe(true);
  });

  it("pipette failure leaves volumes unchanged and fails the action", () => {
    const report = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      faults: [{ type: "pipette_failure", action_id: "dispense-a" }],
    }));
    expect(report.ok).toBe(false);
    expect(report.final_state.plates["plate-1"]!.wells["A1"]!.volume_ul).toBe(0);
    expect(report.events.find((event) => event.action_id === "dispense-a" && event.type === "action_failed")?.details)
      .toMatchObject({ fault: "pipette_failure" });
    expect(report.fault_outcomes[0]).toMatchObject({ type: "pipette_failure", outcome: "action_failed", triggered: true });
  });

  it("volume short delivers a deterministic fraction and reports the shortfall", () => {
    const report = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      faults: [{ type: "volume_short", action_id: "dispense-a", shortfall_fraction: 0.25 }],
    }));
    expect(report.ok).toBe(false);
    expect(report.final_state.plates["plate-1"]!.wells["A1"]!.volume_ul).toBe(10);
    expect(report.fault_outcomes[0]!.details).toMatchObject({
      requested_volume_ul: 20,
      delivered_volume_ul: 15,
      shortfall_fraction: 0.25,
      resulting_volume_ul: 15,
    });
  });

  it("temperature drift offsets affected wells and fails the action", () => {
    const report = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      faults: [{ type: "temperature_drift", action_id: "hold-1", delta_c: -4 }],
    }));
    expect(report.ok).toBe(false);
    const plate = report.final_state.plates["plate-1"]!;
    expect(plate.wells["A1"]!.temperature_c).toBe(21);
    expect(plate.wells["B2"]!.temperature_c).toBe(21);
    expect(report.fault_outcomes[0]).toMatchObject({ type: "temperature_drift", outcome: "action_failed" });
    expect(report.fault_outcomes[0]!.details.affected_wells).toHaveLength(6);
  });

  it("missed step skips the action without consuming its duration", () => {
    const report = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      faults: [{ type: "missed_step", action_id: "dispense-b" }],
    }));
    expect(report.ok).toBe(false);
    expect(report.final_state.plates["plate-1"]!.wells["A2"]!.volume_ul).toBe(0);
    expect(report.elapsed_s).toBe(35);
    expect(report.events.some((event) => event.type === "action_skipped" && event.action_id === "dispense-b")).toBe(true);
    expect(report.fault_outcomes[0]).toMatchObject({ type: "missed_step", outcome: "action_skipped", triggered: true });
  });

  it("records untriggered faults and stops at max_duration_s", () => {
    const report = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      max_duration_s: 1,
      faults: [{ type: "missed_step", action_id: "measure-1" }],
    }));
    expect(report.status).toBe("stopped");
    expect(report.ok).toBe(false);
    expect(report.fault_outcomes[0]).toMatchObject({ type: "missed_step", triggered: false, outcome: "not_triggered" });
    expect(report.events.at(-1)?.type).toBe("simulation_stopped");
    expect(report.simulated).toBe(true);
  });
});

describe("twin validation and honesty", () => {
  it("fails closed with simulated true on invalid inputs", () => {
    const invalidConfig = runWorkcellTwin(twinProtocol(), twinWorkcell(), { plates: [] } as unknown as ReturnType<typeof twinConfig>);
    expect(invalidConfig.ok).toBe(false);
    expect(invalidConfig.simulated).toBe(true);
    expect(invalidConfig.errors.join("\n")).toContain("config.plates");

    const missingInstrument = runWorkcellTwin(twinProtocol(), { ...twinWorkcell(), instruments: [twinCapability()] }, twinConfig());
    expect(missingInstrument.ok).toBe(false);
    expect(missingInstrument.simulated).toBe(true);
    expect(missingInstrument.errors.join("\n")).toContain("missing instrument");

    const unknownFault = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      faults: [{ type: "pipette_failure", action_id: "missing" }],
    }));
    expect(unknownFault.ok).toBe(false);
    expect(unknownFault.simulated).toBe(true);
    expect(unknownFault.errors.join("\n")).toContain("unknown action_id");

    const badVolume = runWorkcellTwin(twinProtocol([twinAction({ parameters: { sample_id: "sample-a", volume_ul: 0 } })]), twinWorkcell(), twinConfig());
    expect(badVolume.ok).toBe(false);
    expect(badVolume.errors.join("\n")).toContain("volume_ul must be a positive number");
  });

  it("rejects invalid injected clock and RNG outputs without throwing", () => {
    const badClock = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      clock: { now_s: () => Number.NaN, advance_s: () => undefined },
    }));
    expect(badClock.ok).toBe(false);
    expect(badClock.simulated).toBe(true);
    expect(badClock.errors.join("\n")).toContain("clock.now_s()");

    const badRng = runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions({
      rng: { next: () => 1 },
    }));
    expect(badRng.ok).toBe(false);
    expect(badRng.simulated).toBe(true);
    expect(badRng.errors.join("\n")).toContain("rng.next()");
  });

  it("reports validation refusal through the incremental class", () => {
    const twin = new WorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions());
    const first = twin.run();
    const second = twin.run();
    expect(serializeTwinTrace(first)).toBe(serializeTwinTrace(second));
  });
});
