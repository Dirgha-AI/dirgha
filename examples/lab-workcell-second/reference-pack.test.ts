import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  validateProtocol,
  validateWorkcell,
  type LabProtocol,
  type LabWorkcell,
} from "../../packages/lab-contracts/src/index.js";
import {
  runShadowRequest,
  runSupervisedRequest,
  scheduleAssays,
  validateAssaySchedulePlan,
  type AssayScheduleRequest,
} from "../../packages/lab-sdk/src/index.js";

const dir = new URL("./", import.meta.url);
const load = (name: string): any => JSON.parse(readFileSync(new URL(name, dir), "utf8"));
const workcell = load("workcell.json") as LabWorkcell;
const protocol = load("protocol.json") as LabProtocol;
const plan = load("plan.json") as AssayScheduleRequest;

describe("second workcell image", () => {
  it("parses and validates the frozen contracts", () => {
    expect(validateWorkcell(workcell)).toEqual([]);
    expect(validateProtocol(protocol)).toEqual([]);
    expect(workcell.instruments).toHaveLength(3);
    expect(new Set(workcell.instruments.map((instrument) => instrument.instrument_id)).size).toBe(3);
  });

  it("runs the same compiler and shadow path without a fork", async () => {
    const result = await runShadowRequest({ campaign_id: "second-cell-shadow-001", workcell, protocol });
    expect(result.ok).toBe(true);
    expect(result.compiled?.actions).toHaveLength(6);
    expect(result.verification?.ok).toBe(true);
  });

  it("runs the supervised path through the generic offline drivers", async () => {
    const result = await runSupervisedRequest({
      campaign_id: "second-cell-supervised-001",
      approval_ref: "approval:second-cell-simulated-001",
      workcell,
      protocol,
      samples: [
        { sample_id: "sample-a", kind: "protein", quantity: 1, unit: "vial" },
        { sample_id: "sample-b", kind: "protein", quantity: 1, unit: "vial" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.observations).toHaveLength(4);
    expect(result.assay?.qc.passed).toBe(true);
    expect(result.verification?.ok).toBe(true);
  });

  it("schedules the plan without instrument double-booking", () => {
    const result = scheduleAssays(workcell, plan);
    expect(validateAssaySchedulePlan(result)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.reservations).toHaveLength(4);
    const prep = result.reservations.filter((entry) => entry.instrument_id === "prep-liquid-handler");
    expect(prep).toHaveLength(2);
    expect(Date.parse(prep[1]!.starts_at)).toBe(Date.parse(prep[0]!.ends_at) + 5000);
    const reader = result.reservations.filter((entry) => entry.instrument_id === "reader-a");
    expect(reader).toHaveLength(2);
    expect(Date.parse(reader[0]!.starts_at)).toBe(Date.parse(plan.starts_at));
  });

  it("reports an explicit-start conflict instead of shifting silently", () => {
    const conflict = scheduleAssays(workcell, {
      starts_at: plan.starts_at,
      assays: [
        { assay_id: "first", instrument_id: "reader-a", duration_s: 60 },
        { assay_id: "overlap", instrument_id: "reader-a", duration_s: 30, requested_start: plan.starts_at },
      ],
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts).toHaveLength(1);
    expect(conflict.conflicts[0]!.assay_id).toBe("overlap");
    expect(conflict.reservations).toHaveLength(1);
  });
});
