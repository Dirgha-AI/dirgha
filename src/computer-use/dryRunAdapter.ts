/**
 * Inert dry-run adapter for the computer-use spike.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { AdapterResult, ComputerUseAdapter } from "./adapter.js";
import {
  computeStepDigest,
  type ApprovalToken,
  type Sha256Digest,
  type Step,
} from "./planner.js";

export interface DryRunRecord {
  readonly step: Step;
  readonly stepDigest: Sha256Digest;
  readonly approvalPlanDigest: Sha256Digest | null;
}

/**
 * Records exactly what it was asked to execute and returns simulated results.
 * It has no OS, browser, network, or input-injection capability.
 */
export class DryRunAdapter implements ComputerUseAdapter {
  readonly name = "dry-run";
  private readonly records: DryRunRecord[] = [];

  get executedSteps(): readonly Step[] {
    return this.records.map((record) => record.step);
  }

  get executions(): readonly DryRunRecord[] {
    return this.records;
  }

  async execute(step: Step, approvalToken?: ApprovalToken): Promise<AdapterResult> {
    const record: DryRunRecord = {
      step: structuredClone(step),
      stepDigest: computeStepDigest(step),
      approvalPlanDigest: approvalToken?.planDigest ?? null,
    };
    this.records.push(record);

    return {
      stepId: step.id,
      status: "simulated",
      simulated: true,
      content: `Dry-run: ${step.action.kind} target ${step.target.id}`,
      data: {
        stepDigest: record.stepDigest,
        targetDigest: step.target.digest,
        approvalPlanDigest: record.approvalPlanDigest,
      },
    };
  }
}
