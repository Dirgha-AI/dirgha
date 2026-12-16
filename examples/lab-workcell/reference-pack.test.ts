import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  validateCampaignObjective,
  validateCapability,
  validateProtocol,
  validateWorkcell,
  type LabProtocol,
  type LabWorkcell,
} from "../../packages/lab-contracts/src/index.js";
import {
  runOptimizationCampaign,
  runShadowRequest,
  runSupervisedRequest,
  type OptimizationCampaignRequest,
  type ShadowCampaignInput,
  type SupervisedRequest,
} from "../../packages/lab-sdk/src/index.js";

const dir = new URL("./", import.meta.url);
const load = (name: string): any => JSON.parse(readFileSync(new URL(name, dir), "utf8"));
const workcell = load("workcell.json") as LabWorkcell;
const protocol = load("protocol.json") as LabProtocol;

describe("offline lab reference pack", () => {
  it("parses every JSON file, validates frozen contracts, and matches SDK request shapes", () => {
    for (const file of ["workcell.json", "protocol.json", "shadow-request.json", "supervised-request.json", "campaign.json", "samples.json"]) {
      expect(() => load(file)).not.toThrow();
    }
    expect(validateProtocol(protocol)).toEqual([]);
    for (const instrument of workcell.instruments) expect(validateCapability(instrument)).toEqual([]);
    expect(validateWorkcell(workcell)).toEqual([]);

    const shadow = load("shadow-request.json") as ShadowCampaignInput;
    const supervised = load("supervised-request.json") as SupervisedRequest;
    const campaign = load("campaign.json") as OptimizationCampaignRequest;
    expect(shadow.workcell).toEqual(workcell);
    expect(shadow.protocol).toEqual(protocol);
    expect(supervised.workcell).toEqual(workcell);
    expect(supervised.protocol).toEqual(protocol);
    expect(supervised.samples).toEqual(load("samples.json"));
    expect(supervised.samples).toHaveLength(2);
    expect(supervised.approval_ref).toBeTruthy();
    expect(validateCampaignObjective(campaign.objective)).toEqual([]);
  });

  it("runs the reference shadow request through the SDK", async () => {
    const report = await runShadowRequest(load("shadow-request.json") as ShadowCampaignInput);
    expect(report.ok).toBe(true);
    expect(report.compiled?.actions).toHaveLength(4);
    expect(report.simulation?.state.completed_action_ids).toHaveLength(4);
    expect(report.simulation?.observed_duration_s).toBe(4);
    expect(report.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
  });

  it("runs the reference supervised request with six observations", async () => {
    const report = await runSupervisedRequest(load("supervised-request.json") as SupervisedRequest);
    expect(report.ok).toBe(true);
    expect(report.observations).toHaveLength(6);
    expect(report.observations.filter((entry) => entry.sample_id === "sample-a").map((entry) => entry.value)).toEqual([62.4, 62.4, 62.4]);
    expect(report.observations.filter((entry) => entry.sample_id === "sample-b").map((entry) => entry.value)).toEqual([67.8, 67.8, 67.8]);
    expect(report.assay?.qc.passed).toBe(true);
    expect(report.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
  });

  it("runs the deterministic quadratic campaign to its target", async () => {
    const request = load("campaign.json") as OptimizationCampaignRequest;
    const first = await runOptimizationCampaign(request);
    const second = await runOptimizationCampaign(request);
    expect(first.ok).toBe(true);
    expect(first.report.experiments).toHaveLength(5);
    expect(first.report.best_value).toBe(0);
    expect(first.report.best_parameters).toEqual({ x: 0, y: 0 });
    expect(first.report.total_cost_cents).toBe(0);
    expect(first.report.stopped_reason).toBe("target_reached");
    expect(second.report).toEqual(first.report);
    expect(second.reproducibility).toEqual(first.reproducibility);
    expect(first.verification.ok).toBe(true);
  });
});
