/** Built-in deterministic campaign instrument. */

import { createHash } from "node:crypto";
import type { CampaignObjective, ExperimentProposal, ExperimentResult } from "../../lab-contracts/src/index.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Sum of squared parameters, negated when the objective is maximized. */
export function quadraticInstrument(objective: CampaignObjective): (proposal: ExperimentProposal) => ExperimentResult {
  const direction = objective.direction === "maximize" ? -1 : 1;
  return (proposal) => {
    const squaredError = Object.keys(proposal.parameters).sort().reduce((sum, key) => sum + proposal.parameters[key]! ** 2, 0);
    const value = squaredError === 0 ? 0 : direction * squaredError;
    const raw = canonicalJson({ parameters: proposal.parameters, value });
    return {
      experiment_id: proposal.proposal_id,
      parameters: proposal.parameters,
      value,
      cost_cents: 0,
      raw_sha256: createHash("sha256").update(raw, "utf8").digest("hex"),
    };
  };
}
