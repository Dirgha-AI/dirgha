/** Offline closed-loop campaign tests. */

import { describe, expect, it } from "vitest";
import {
  validateReproducibilityManifest,
  type CampaignObjective,
  type ExperimentProposal,
  type ExperimentResult,
} from "../../lab-contracts/src/index.js";
import { runCampaign } from "../src/index.js";

function objective(overrides: Partial<CampaignObjective> = {}): CampaignObjective {
  return {
    metric: "score",
    direction: "maximize",
    bounds: { x: { min: 0, max: 1 } },
    max_experiments: 9,
    ...overrides,
  };
}

function instrument(proposal: ExperimentProposal): ExperimentResult {
  const x = proposal.parameters.x!;
  return {
    experiment_id: `exp-${proposal.proposal_id}`,
    parameters: proposal.parameters,
    value: -((x - 0.7) ** 2),
    cost_cents: 100,
    raw_sha256: "a".repeat(64),
  };
}

describe("runCampaign", () => {
  it("runs a grid campaign to a declared target and seals evidence", async () => {
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective({ target: -0.01 }),
      policy: "grid",
      instrument,
    });
    expect(result.ok).toBe(true);
    expect(result.report.stopped_reason).toBe("target_reached");
    expect(result.report.best_value).toBeGreaterThanOrEqual(-0.01);
    expect(result.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
    expect(validateReproducibilityManifest(result.reproducibility)).toEqual([]);
  });

  it("stops at the experiment budget", async () => {
    const result = await runCampaign({ campaign_id: "campaign-1", objective: objective(), policy: "random", seed: 7, instrument });
    expect(result.report.experiments).toHaveLength(9);
    expect(result.report.stopped_reason).toBe("budget_experiments");
  });

  it("stops at the cost budget", async () => {
    const result = await runCampaign({ campaign_id: "campaign-1", objective: objective({ max_cost_cents: 250 }), policy: "grid", instrument });
    expect(result.report.experiments).toHaveLength(3);
    expect(result.report.total_cost_cents).toBe(300);
    expect(result.report.stopped_reason).toBe("budget_cost");
  });

  it("records instrument failure without raising", async () => {
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective(),
      policy: "random",
      instrument: () => { throw new Error("reader offline"); },
    });
    expect(result.ok).toBe(false);
    expect(result.report.stopped_reason).toBe("instrument_failure");
    expect(result.report.experiments).toEqual([]);
  });

  it("rejects proposal/result parameter mismatch", async () => {
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective(),
      policy: "random",
      instrument: (proposal) => ({ ...instrument(proposal), parameters: { x: 0.123 } }),
    });
    expect(result.ok).toBe(false);
    expect(result.report.stopped_reason).toBe("instrument_failure");
  });

  it("rejects duplicate experiment ids", async () => {
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective(),
      policy: "random",
      instrument: (proposal) => ({ ...instrument(proposal), experiment_id: "duplicate" }),
    });
    expect(result.ok).toBe(false);
    expect(result.report.experiments).toHaveLength(1);
  });

  it("supports HMAC-sealed evidence", async () => {
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective({ max_experiments: 2 }),
      policy: "random",
      seed: 1,
      instrument,
      seal: { scheme: "hmac-sha256-dev", key: "campaign-key" },
    });
    expect(result.verification).toMatchObject({ ok: true, trust: "hmac-sha256-dev" });
  });

  it("is deterministic for the same seed and inputs", async () => {
    const first = await runCampaign({ campaign_id: "campaign-1", objective: objective({ max_experiments: 4 }), policy: "random", seed: 11, instrument });
    const second = await runCampaign({ campaign_id: "campaign-1", objective: objective({ max_experiments: 4 }), policy: "random", seed: 11, instrument });
    expect(second.report).toEqual(first.report);
    expect(second.reproducibility.report_sha256).toBe(first.reproducibility.report_sha256);
  });

  it("stops on wallclock budget", async () => {
    let calls = 0;
    const result = await runCampaign({
      campaign_id: "campaign-1",
      objective: objective({ max_duration_s: 1 }),
      policy: "random",
      clock: () => new Date(calls++ * 2000),
      instrument,
    });
    expect(result.report.stopped_reason).toBe("wallclock");
    expect(result.report.experiments).toHaveLength(0);
  });

  it("rejects invalid objectives before execution", async () => {
    await expect(runCampaign({ campaign_id: "campaign-1", objective: objective({ max_experiments: 0 }), policy: "random", instrument })).rejects.toThrow("invalid objective");
  });
});
