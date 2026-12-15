import type { CampaignObjective, ExperimentResult } from "../../lab-contracts/src/index.js";

export const RAW_SHA256 = "a".repeat(64);

export function objective(overrides: Partial<CampaignObjective> = {}): CampaignObjective {
  return {
    metric: "score",
    direction: "maximize",
    bounds: { x: { min: 0, max: 1 } },
    max_experiments: 16,
    ...overrides,
  };
}

export function result(
  experimentId: string,
  parameters: Readonly<Record<string, number>>,
  value = 0,
): ExperimentResult {
  return {
    experiment_id: experimentId,
    parameters,
    value,
    cost_cents: 0,
    raw_sha256: RAW_SHA256,
  };
}
